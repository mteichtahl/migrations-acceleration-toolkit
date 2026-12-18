import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STSClient } from '@aws-sdk/client-sts';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { BedrockClient } from '@aws-sdk/client-bedrock';
import { SSMClient } from '@aws-sdk/client-ssm';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import * as aws from '../src/aws.js';

const notFound = () => Object.assign(new Error('Stack with id x does not exist'), { name: 'ValidationError' });
function stub(world) {
  const sent = [];
  const handler = async function (cmd) {
    const n = cmd.constructor.name; sent.push([n, cmd.input]);
    const f = world[n]; if (!f) throw new Error('unexpected ' + n);
    return f(cmd.input);
  };
  for (const C of [STSClient, CloudFormationClient, EC2Client, ServiceQuotasClient, BedrockClient, SSMClient, CloudWatchLogsClient]) C.prototype.send = handler;
  STSClient.prototype.__creds = true;
  return sent;
}
const target = { region: 'us-east-1', profile: undefined };
process.env.AWS_ACCESS_KEY_ID = 'AKIATEST'; process.env.AWS_SECRET_ACCESS_KEY = 'x'; process.env.AWS_SESSION_TOKEN = 'tok';

const healthy = {
  GetCallerIdentityCommand: () => ({ Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/A/me' }),
  DescribeInstanceTypeOfferingsCommand: () => ({ InstanceTypeOfferings: [{ Location: 'us-east-1a' }, { Location: 'us-east-1b' }] }),
  DescribeVpcsCommand: () => ({ Vpcs: [{}] }),
  DescribeAddressesCommand: () => ({ Addresses: [] }),
  GetServiceQuotaCommand: () => ({ Quota: { Value: 5 } }),
  GetInferenceProfileCommand: () => ({}),
  DescribeStacksCommand: () => { throw notFound(); },
};

test('preflight: healthy account is ready', async () => {
  stub(healthy);
  const r = await aws.preflight(target, 'global.anthropic.claude-sonnet-5-5');
  assert.equal(r.ready, true, JSON.stringify(r.checks));
  assert.deepEqual(r.checks.map((c) => c.state), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'info', 'ok']);
});

test('preflight: full VPC quota and running installer block the install', async () => {
  stub({ ...healthy, DescribeVpcsCommand: () => ({ Vpcs: [{}, {}, {}, {}] }),
    DescribeStacksCommand: ({ StackName }) => { if (StackName === 'mat-installer') return { Stacks: [{ StackStatus: 'CREATE_IN_PROGRESS' }] }; throw notFound(); } });
  const r = await aws.preflight(target, 'global.anthropic.claude-sonnet-5-5');
  assert.equal(r.ready, false);
  assert.equal(r.checks.find((c) => c.id === 'vpc').state, 'fail');
  assert.equal(r.checks.find((c) => c.id === 'existing').state, 'fail');
  assert.equal(r.checks.find((c) => c.id === 'existing').leftover, 'running');
});

test('leftover installs are described by what the user can do', async () => {
  assert.equal(aws.leftoverKind('CREATE_IN_PROGRESS'), 'running');
  assert.equal(aws.leftoverKind('CREATE_COMPLETE'), 'done');
  assert.equal(aws.leftoverKind('ROLLBACK_COMPLETE'), 'failed');
  assert.equal(aws.leftoverKind('CREATE_FAILED'), 'failed');
  assert.equal(aws.leftoverKind('DELETE_IN_PROGRESS'), 'deleting');
  assert.equal(aws.leftoverKind('DELETE_FAILED'), 'stuck');
  stub({ ...healthy, DescribeStacksCommand: ({ StackName }) => { if (StackName === 'mat-installer') return { Stacks: [{ StackStatus: 'DELETE_IN_PROGRESS' }] }; throw notFound(); } });
  const r = await aws.preflight(target, 'global.anthropic.claude-sonnet-5-5');
  assert.equal(r.ready, false);
  assert.equal(r.checks.find((c) => c.id === 'existing').leftover, 'deleting');
});

test('preflight: missing Bedrock model is a warning, not a blocker', async () => {
  stub({ ...healthy, GetInferenceProfileCommand: () => { throw Object.assign(new Error('nope'), { name: 'ResourceNotFoundException' }); } });
  const r = await aws.preflight(target, 'global.anthropic.claude-sonnet-5-5');
  assert.equal(r.ready, true);
  assert.equal(r.checks.find((c) => c.id === 'bedrock').state, 'warn');
});

test('launch sends the template and parameters', async () => {
  const sent = stub({ CreateStackCommand: () => ({ StackId: 'arn:stack' }), DescribeInstanceTypeOfferingsCommand: () => ({ InstanceTypeOfferings: [{ Location: 'us-east-1b' }, { Location: 'us-east-1a' }] }) });
  const v = aws.validate({ AdminEmail: 'a@b.co', BedrockModel: 'm', InstanceClass: 't4g', InstanceSize: 'large', DataStorage: 'ebs', EbsVolumeSize: '100', ChatAgent: 'strands' });
  await aws.launch(target, v.params, { keepOnFailure: true });
  const input = sent.find(([n]) => n === 'CreateStackCommand')[1];
  assert.equal(input.StackName, 'mat-installer');
  assert.equal(input.OnFailure, 'DO_NOTHING');
  assert.deepEqual(input.Capabilities, ['CAPABILITY_IAM']);
  assert.match(input.TemplateBody, /MatReadyHandle/);
  assert.ok(input.TemplateBody.length < 51200, 'template must fit TemplateBody limit');
  assert.equal(input.Parameters.find((p) => p.ParameterKey === 'AdminEmail').ParameterValue, 'a@b.co');
  assert.equal(input.Parameters.find((p) => p.ParameterKey === 'BuilderInstanceType').ParameterValue, 't4g.large');
  assert.equal(input.Parameters.find((p) => p.ParameterKey === 'BuilderAz').ParameterValue, 'us-east-1a');
});

test('status: maps builder progress and finished stack', async () => {
  const created = new Date(Date.now() - 600000);
  stub({
    DescribeStacksCommand: () => ({ Stacks: [{ StackStatus: 'CREATE_IN_PROGRESS', CreationTime: created, Outputs: [] }] }),
    GetParameterCommand: () => ({ Parameter: { Value: 'prepare|Preparing account 1 in us-east-1', LastModifiedDate: new Date() } }),
    DescribeStackEventsCommand: () => ({ StackEvents: [{ ResourceType: 'AWS::EC2::Instance', ResourceStatus: 'CREATE_COMPLETE', Timestamp: new Date() }, { ResourceType: 'AWS::EC2::VPC', ResourceStatus: 'CREATE_IN_PROGRESS', Timestamp: new Date() }] }),
  });
  let s = await aws.status(target);
  assert.equal(s.state, 'running');
  assert.equal(s.steps[s.phase].key, 'prepare');
  assert.deepEqual(s.setup.map((e) => e.m), ['Network: starting', 'Build server: ready']);

  stub({
    DescribeStacksCommand: () => ({ Stacks: [{ StackStatus: 'CREATE_COMPLETE', CreationTime: created, Outputs: [{ OutputKey: 'MatUrl', OutputValue: 'https://mat-123.us-east-1.elb.amazonaws.com' }] }] }),
    GetParameterCommand: () => ({ Parameter: { Value: 'old run', LastModifiedDate: new Date(0) } }),
    DescribeStackEventsCommand: () => ({ StackEvents: [] }),
  });
  s = await aws.status(target);
  assert.equal(s.state, 'done');
  assert.equal(s.matUrl, 'https://mat-123.us-east-1.elb.amazonaws.com');

  // An install from before 0.4.4 stored a bare name or nothing: read MAT's own stack instead.
  stub({
    DescribeStacksCommand: (i) => i.StackName === 'mat'
      ? { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Outputs: [{ OutputKey: 'maturl8A1B2C', OutputValue: 'mat-9.sa-east-1.elb.amazonaws.com' }] }] }
      : { Stacks: [{ StackStatus: 'CREATE_COMPLETE', CreationTime: created, Outputs: [{ OutputKey: 'MatUrl', OutputValue: '' }] }] },
    GetParameterCommand: () => ({ Parameter: { Value: 'done|DONE', LastModifiedDate: new Date() } }),
    DescribeStackEventsCommand: () => ({ StackEvents: [] }),
  });
  s = await aws.status(target);
  assert.equal(s.matUrl, 'https://mat-9.sa-east-1.elb.amazonaws.com');
});

test('status: failure reasons come through', async () => {
  stub({
    DescribeStacksCommand: () => ({ Stacks: [{ StackStatus: 'ROLLBACK_COMPLETE', CreationTime: new Date(), Outputs: [] }] }),
    GetParameterCommand: () => { throw new Error('none'); },
    DescribeStackEventsCommand: () => ({ StackEvents: [{ ResourceStatus: 'CREATE_FAILED', LogicalResourceId: 'MatReady', ResourceStatusReason: 'MAT install failed at deploy.sh' }] }),
  });
  const s = await aws.status(target);
  assert.equal(s.state, 'failed');
  assert.match(s.problems[0], /deploy\.sh/);
});

test('logs: waits until the build server exists, then pages forward', async () => {
  stub({ DescribeStackResourceCommand: () => ({ StackResourceDetail: { PhysicalResourceId: '' } }) });
  assert.equal((await aws.logs(target)).waiting, true);

  let calls = 0;
  const sent = stub({
    DescribeStackResourceCommand: () => ({ StackResourceDetail: { PhysicalResourceId: 'i-0abc123' } }),
    GetLogEventsCommand: ({ nextToken }) => {
      calls++;
      if (!nextToken) return { events: [{ timestamp: 1, message: '@@MAT-STEP tools@@ Installing build tools' }, { timestamp: 2, message: 'dnf ok\r' }], nextForwardToken: 'f/2' };
      return { events: [], nextForwardToken: nextToken };
    },
  });
  const r = await aws.logs(target);
  assert.equal(r.waiting, false);
  assert.equal(r.events.length, 2);
  assert.equal(r.events[1].m, 'dnf ok');
  assert.equal(r.next, 'f/2');
  assert.equal(sent.find(([n]) => n === 'GetLogEventsCommand')[1].logGroupName, '/mat-installer/builder');
  const again = await aws.logs(target, 'f/2');
  assert.equal(again.events.length, 0);
  assert.equal(again.next, 'f/2');
});

test('logs: missing log stream means still waiting', async () => {
  stub({
    DescribeStackResourceCommand: () => ({ StackResourceDetail: { PhysicalResourceId: 'i-0abc123' } }),
    GetLogEventsCommand: () => { throw Object.assign(new Error('nope'), { name: 'ResourceNotFoundException' }); },
  });
  assert.equal((await aws.logs(target)).waiting, true);
});

const SPEC = { 't4g.large': [2, 8], 't4g.xlarge': [4, 16], 't4g.2xlarge': [8, 32], 'm7g.large': [2, 8], 'm7g.xlarge': [4, 16], 'm7g.2xlarge': [8, 32], 'm7g.4xlarge': [16, 64],
  'm6g.large': [2, 8], 'm8g.large': [2, 8], 'c7g.xlarge': [4, 8], 'r7g.large': [2, 16], 'm6g.xlarge': [4, 16] };
const capWorld = (offered) => ({
  DescribeInstanceTypeOfferingsCommand: ({ Filters }) => ({ InstanceTypeOfferings: Filters[0].Values.filter((t) => offered.includes(t)).flatMap((t) => [{ InstanceType: t, Location: 'ap-southeast-2a' }, { InstanceType: t, Location: 'ap-southeast-2b' }]) }),
  DescribeInstanceTypesCommand: ({ InstanceTypes }) => ({ InstanceTypes: InstanceTypes.filter((t) => SPEC[t]).map((t) => ({ InstanceType: t, VCpuInfo: { DefaultVCpus: SPEC[t][0] }, MemoryInfo: { SizeInMiB: SPEC[t][1] * 1024 } })) }),
});

test('alternatives: MAT server picks the same-size twin first, never smaller', async () => {
  stub(capWorld(['t4g.large', 't4g.xlarge', 'm7g.large', 'm7g.xlarge', 'm7g.2xlarge']));
  const r = await aws.alternatives(target, 'server', 't4g.large');
  assert.deepEqual(r.options.map((o) => o.type), ['m7g.large', 't4g.xlarge', 'm7g.xlarge']);
  assert.equal(r.options[0].bigger, false);
  assert.equal(r.options[1].bigger, true);
});

test('alternatives: only types deploy.sh accepts for the MAT server', async () => {
  stub(capWorld(['t4g.large', 'm6g.large', 'm8g.large', 'm7g.xlarge']));
  const r = await aws.alternatives(target, 'server', 't4g.large');
  assert.deepEqual(r.options.map((o) => o.type), ['m7g.xlarge']);
});

test('alternatives: build server can use other Graviton families', async () => {
  stub(capWorld(['m6g.large', 'r7g.large', 'c7g.xlarge', 't4g.xlarge']));
  const r = await aws.alternatives(target, 'builder', 't4g.large');
  assert.equal(r.options[0].type, 'm6g.large');
  assert.ok(r.options.every((o) => o.memGiB >= 8 && o.vcpu >= 2));
});

test('decide: MAT server choice is handed to the waiting build server', async () => {
  const sent = stub({ PutParameterCommand: () => ({}) });
  await aws.decide(target, 'server', 'm7g.large');
  assert.deepEqual(sent[0][1], { Name: '/mat-installer/decision', Value: 'use:m7g.large', Type: 'String', Overwrite: true });
  await assert.rejects(aws.decide(target, 'server', 'x1e.32xlarge'));
  await aws.decide(target, 'server', 'cancel');
  assert.equal(sent.at(-1)[1].Value, 'cancel');
});

test('status: asks for a decision when MAT server has no capacity', async () => {
  stub({
    DescribeStacksCommand: () => ({ Stacks: [{ StackStatus: 'CREATE_IN_PROGRESS', CreationTime: new Date(Date.now() - 1e6), Outputs: [], Parameters: [] }] }),
    GetParameterCommand: () => ({ Parameter: { Value: 'capacity|t4g.large', LastModifiedDate: new Date() } }),
    DescribeStackEventsCommand: () => ({ StackEvents: [] }),
  });
  const s = await aws.status(target);
  assert.deepEqual(s.needDecision, { kind: 'server', type: 't4g.large' });
  assert.equal(s.steps[s.phase].key, 'deploy');
});

test('status: asks for a decision when the build server has no capacity', async () => {
  stub({
    DescribeStacksCommand: () => ({ Stacks: [{ StackStatus: 'ROLLBACK_COMPLETE', CreationTime: new Date(), Outputs: [], Parameters: [{ ParameterKey: 'BuilderInstanceType', ParameterValue: 't4g.large' }] }] }),
    GetParameterCommand: () => { throw new Error('none'); },
    DescribeStackEventsCommand: () => ({ StackEvents: [{ ResourceType: 'AWS::EC2::Instance', ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: 'We currently do not have sufficient t4g.large capacity in the Availability Zone you requested (ap-southeast-2a).', Timestamp: new Date() }] }),
  });
  const s = await aws.status(target);
  assert.deepEqual(s.needDecision, { kind: 'builder', type: 't4g.large', settled: true });
});

test('relaunch: clears the failed install and starts again with the new build server type', async () => {
  let deleted = false;
  const params = [['AdminEmail', 'a@b.co'], ['BedrockModel', 'm'], ['InstanceClass', 't4g'], ['InstanceSize', 'large'], ['DataStorage', 'ebs'], ['EbsVolumeSize', '100'], ['ChatAgent', 'strands'], ['HostedZoneId', ''], ['BuilderInstanceType', 't4g.large'], ['BuilderAz', 'ap-southeast-2a'], ['BuilderImageId', '/aws/service/x']].map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }));
  const sent = stub({
    ...capWorld(['m6g.large']),
    DescribeStacksCommand: () => { if (deleted) throw notFound(); return { Stacks: [{ StackStatus: 'ROLLBACK_COMPLETE', Parameters: params, DisableRollback: false }] }; },
    DeleteStackCommand: () => { deleted = true; return {}; },
    CreateStackCommand: () => ({ StackId: 'arn:new' }),
  });
  await aws.relaunchBuilder(target, 'm6g.large', { pollMs: 1 });
  const create = sent.find(([n]) => n === 'CreateStackCommand')[1];
  const p = Object.fromEntries(create.Parameters.map((x) => [x.ParameterKey, x.ParameterValue]));
  assert.equal(p.BuilderInstanceType, 'm6g.large');
  assert.equal(p.BuilderAz, 'ap-southeast-2b');
  assert.equal(p.AdminEmail, 'a@b.co');
  assert.equal(p.BuilderImageId, undefined);
});

test('listModels lists text models, Anthropic first, and recommends a global Claude Sonnet profile', async () => {
  stub({
    ListFoundationModelsCommand: () => ({ modelSummaries: [
      { modelId: 'anthropic.claude-sonnet-5-5', modelName: 'Claude Sonnet 5.5', providerName: 'Anthropic', inferenceTypesSupported: ['INFERENCE_PROFILE'], modelLifecycle: { status: 'ACTIVE' } },
      { modelId: 'anthropic.claude-haiku-5-5', modelName: 'Claude Haiku 5.5', providerName: 'Anthropic', inferenceTypesSupported: ['ON_DEMAND', 'INFERENCE_PROFILE'], modelLifecycle: { status: 'ACTIVE' } },
      { modelId: 'amazon.nova-pro-v1:0', modelName: 'Nova Pro', providerName: 'Amazon', inferenceTypesSupported: ['ON_DEMAND'], modelLifecycle: { status: 'ACTIVE' } },
      { modelId: 'anthropic.claude-old', modelName: 'Old', providerName: 'Anthropic', inferenceTypesSupported: ['ON_DEMAND'], modelLifecycle: { status: 'LEGACY' } },
    ] }),
    ListInferenceProfilesCommand: () => ({ inferenceProfileSummaries: [
      { inferenceProfileId: 'apac.anthropic.claude-sonnet-5-5', status: 'ACTIVE', type: 'SYSTEM_DEFINED' },
      { inferenceProfileId: 'global.anthropic.claude-sonnet-5-5', status: 'ACTIVE', type: 'SYSTEM_DEFINED' },
      { inferenceProfileId: 'global.cohere.embed-v4', status: 'ACTIVE', type: 'SYSTEM_DEFINED' },
    ] }),
  });
  const r = await aws.listModels(target);
  assert.equal(r.recommended, 'global.anthropic.claude-sonnet-5-5');
  const ids = r.options.map((o) => o.id);
  assert.deepEqual(ids, ['global.anthropic.claude-sonnet-5-5', 'apac.anthropic.claude-sonnet-5-5', 'anthropic.claude-haiku-5-5', 'amazon.nova-pro-v1:0']);
  assert.equal(r.options[0].where, 'Global routing');
  assert.equal(r.options[2].where, 'This Region only');
});

test('matUrl adds https to a bare load balancer name and rejects junk', async () => {
  const { matUrl } = await import('../src/aws.js');
  assert.equal(matUrl('mat-alb-1.sa-east-1.elb.amazonaws.com'), 'https://mat-alb-1.sa-east-1.elb.amazonaws.com');
  assert.equal(matUrl('https://mat.example.com'), 'https://mat.example.com');
  assert.equal(matUrl('javascript:alert(1)'), '');
  assert.equal(matUrl(''), '');
});
