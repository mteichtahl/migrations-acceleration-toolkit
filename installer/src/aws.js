// All AWS calls the installer makes. Credentials come from the user's own
// machine through the AWS SDK default chain (env vars, SSO, ~/.aws profiles).

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadSharedConfigFiles } from '@smithy/shared-ini-file-loader';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import {
  CloudFormationClient,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStacksCommand,
  DescribeStackEventsCommand,
  DescribeStackResourceCommand,
} from '@aws-sdk/client-cloudformation';
import { CloudWatchLogsClient, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  EC2Client,
  DescribeInstanceTypeOfferingsCommand,
  DescribeVpcsCommand,
  DescribeAddressesCommand,
  DescribeInstanceTypesCommand,
} from '@aws-sdk/client-ec2';
import { ServiceQuotasClient, GetServiceQuotaCommand } from '@aws-sdk/client-service-quotas';
import { BedrockClient, GetFoundationModelCommand, GetInferenceProfileCommand, ListFoundationModelsCommand, ListInferenceProfilesCommand } from '@aws-sdk/client-bedrock';
import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';

export const STACK = 'mat-installer';
export const MAT_STACK = 'mat';
export const STATUS_PARAM = '/mat-installer/status';
export const LOG_GROUP = '/mat-installer/builder';
export const DECISION_PARAM = '/mat-installer/decision';
export const BUILDER_DEFAULT = 't4g.large';

// MAT's own server can only be one of these (deploy.sh accepts t4g and m7g).
export const SERVER_TYPES = [
  ...['large', 'xlarge', '2xlarge'].map((s) => `t4g.${s}`),
  ...['large', 'xlarge', '2xlarge', '4xlarge', '8xlarge', '12xlarge', '16xlarge'].map((s) => `m7g.${s}`),
];
// The build server can be any ARM64 Graviton type with 8 GiB or more.
export const BUILDER_TYPES = [
  't4g.large', 'm7g.large', 'm6g.large', 'm8g.large', 't4g.xlarge', 'm7g.xlarge', 'm6g.xlarge', 'm8g.xlarge',
  'c7g.xlarge', 'c6g.xlarge', 'r7g.large', 'r6g.large', 't4g.2xlarge', 'm7g.2xlarge', 'm6g.2xlarge',
];
const CAPACITY_RE = /InsufficientInstanceCapacity|do not have sufficient .*capacity|Insufficient capacity/i;
const TYPE_RE = /^[a-z0-9]+\.[a-z0-9]+$/;

const TEMPLATE_PATH = fileURLToPath(new URL('../template/mat-installer.yaml', import.meta.url));

// Same rules as the template's AllowedPattern / AllowedValues, checked before
// anything is sent to AWS.
export const FIELDS = {
  AdminEmail: { re: /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/, required: true },
  BedrockModel: { re: /^[A-Za-z0-9._:/-]+$/, required: true },
  InstanceClass: { values: ['t4g', 'm7g'], required: true },
  InstanceSize: { values: ['large', 'xlarge', '2xlarge', '4xlarge', '8xlarge', '12xlarge', '16xlarge'], required: true },
  DataStorage: { values: ['ebs', 'efs'], required: true },
  EbsVolumeSize: { re: /^[0-9]+$/, required: true },
  ChatAgent: { values: ['strands', 'kiro'], required: true },
  HostedZoneId: { re: /^Z[A-Z0-9]+$/ },
  HostedZoneName: { re: /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+\.?$/ },
  DomainName: { re: /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/ },
  UserPoolId: { re: /^[a-z]{2}(-[a-z]+)+-\d_[A-Za-z0-9]+$/ },
  UserPoolDomain: { re: /^[A-Za-z0-9.-]+$/ },
};
const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d$/;
const PROFILE_RE = /^[A-Za-z0-9._@+=,-]{1,128}$/;

export function validate(params) {
  const errors = {};
  const out = {};
  for (const [name, rule] of Object.entries(FIELDS)) {
    const value = String(params?.[name] ?? '').trim();
    if (!value) {
      if (rule.required) errors[name] = 'required';
      out[name] = '';
      continue;
    }
    if (rule.re && !rule.re.test(value)) errors[name] = 'invalid';
    if (rule.values && !rule.values.includes(value)) errors[name] = 'invalid';
    out[name] = value;
  }
  if (out.InstanceClass === 't4g' && !['large', 'xlarge', '2xlarge'].includes(out.InstanceSize)) {
    errors.InstanceSize = 't4g goes up to 2xlarge';
  }
  if (out.DataStorage === 'ebs' && Number(out.EbsVolumeSize) < 20) errors.EbsVolumeSize = 'at least 20 GB';
  return { ok: Object.keys(errors).length === 0, errors, params: out };
}

export function checkTarget({ profile, region }) {
  if (profile && !PROFILE_RE.test(profile)) throw userError('That profile name has characters AWS does not allow.');
  if (!REGION_RE.test(region || '')) throw userError('Choose an AWS Region.');
  return { profile: profile || undefined, region };
}

function userError(message) {
  const e = new Error(message);
  e.userFacing = true;
  return e;
}

// Turns SDK errors into something a person can act on.
export function explain(err, profile) {
  if (err?.userFacing) return err.message;
  const msg = String(err?.message || err);
  const name = err?.name || '';
  const p = profile ? ` --profile ${profile}` : '';
  if (/sso|token.*expired|refresh.*token|The SSO session/i.test(msg) || name === 'TokenProviderError') {
    return `Your AWS sign-in has expired. Run "aws sso login${p}" in a terminal, then choose Connect again.`;
  }
  if (name === 'CredentialsProviderError' || /Could not load credentials|credential/i.test(msg)) {
    return `No AWS credentials found${profile ? ` for profile "${profile}"` : ''}. Sign in with "aws sso login${p}" or "aws configure${p}", then choose Connect again.`;
  }
  if (name === 'ExpiredToken' || name === 'ExpiredTokenException' || /expired/i.test(msg)) {
    return `Your AWS credentials have expired. Refresh them (for example "aws sso login${p}") and choose Connect again.`;
  }
  if (name === 'AccessDenied' || name === 'AccessDeniedException' || /not authorized|AccessDenied/i.test(msg)) {
    return `AWS refused the request: ${msg}`;
  }
  return msg;
}

const cfg = ({ profile, region }) => ({ region, profile, maxAttempts: 3 });

export async function listProfiles() {
  let names = [];
  let regions = {};
  try {
    const { configFile, credentialsFile } = await loadSharedConfigFiles();
    names = [...new Set([...Object.keys(credentialsFile || {}), ...Object.keys(configFile || {})])];
    for (const n of names) regions[n] = configFile?.[n]?.region || credentialsFile?.[n]?.region || '';
  } catch {
    names = [];
  }
  names = names.filter((n) => PROFILE_RE.test(n)).sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)));
  return {
    profiles: names,
    regions,
    envProfile: process.env.AWS_PROFILE || '',
    envCredentials: Boolean(process.env.AWS_ACCESS_KEY_ID),
    envRegion: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || '',
  };
}

export async function whoAmI(target) {
  const sts = new STSClient(cfg(target));
  const id = await sts.send(new GetCallerIdentityCommand({}));
  const creds = await sts.config.credentials();
  return {
    account: id.Account,
    arn: id.Arn,
    temporary: Boolean(creds.sessionToken),
  };
}

async function quotaHeadroom(target, serviceCode, quotaCode, used) {
  const sq = new ServiceQuotasClient(cfg(target));
  const q = await sq.send(new GetServiceQuotaCommand({ ServiceCode: serviceCode, QuotaCode: quotaCode }));
  const limit = q.Quota?.Value ?? 5;
  return { limit, used, free: limit - used };
}

// Each check: { id, label, state: ok | warn | fail | info, detail }
export async function preflight(target, model, serverType = 't4g.large') {
  const checks = [];
  const add = (id, label, state, detail) => checks.push({ id, label, state, detail });
  const run = async (id, label, fn) => {
    try {
      await fn();
    } catch (e) {
      add(id, label, 'warn', `Could not check: ${explain(e, target.profile)}`);
    }
  };

  let who;
  try {
    who = await whoAmI(target);
    add('identity', 'AWS credentials', 'ok', `Account ${who.account} as ${who.arn}`);
    if (!who.temporary) {
      add('temporary', 'Temporary credentials', 'warn', 'These look like long-term access keys. The MAT docs recommend IAM Identity Center (SSO) or another temporary sign-in.');
    } else {
      add('temporary', 'Temporary credentials', 'ok', 'Signed in with temporary credentials.');
    }
  } catch (e) {
    add('identity', 'AWS credentials', 'fail', explain(e, target.profile));
    return { checks, ready: false };
  }

  const ec2 = new EC2Client(cfg(target));
  const cfn = new CloudFormationClient(cfg(target));

  await run('graviton', 'Graviton capacity', async () => {
    const r = await ec2.send(new DescribeInstanceTypeOfferingsCommand({
      LocationType: 'availability-zone',
      Filters: [{ Name: 'instance-type', Values: ['t4g.large'] }],
    }));
    const zones = (r.InstanceTypeOfferings || []).map((o) => o.Location);
    if (zones.length) add('graviton', 'Graviton capacity', 'ok', `t4g.large is offered in ${zones.length} zones.`);
    else add('graviton', 'Graviton capacity', 'fail', 't4g.large is not offered in this Region. Pick another Region.');
  });

  await run('servertype', 'MAT server type', async () => {
    const want = serverType;
    const zones = await offeredAzs(target, want);
    if (zones.length) add('servertype', 'MAT server type', 'ok', `${want} is offered in ${zones.length} zones.`);
    else add('servertype', 'MAT server type', 'fail', `${want} is not offered in this Region. Pick another size or class in Advanced settings.`);
  });

  await run('vpc', 'VPC quota', async () => {
    const vpcs = await ec2.send(new DescribeVpcsCommand({}));
    const h = await quotaHeadroom(target, 'vpc', 'L-F678F1CE', (vpcs.Vpcs || []).length);
    const state = h.free >= 2 ? 'ok' : 'fail';
    add('vpc', 'VPC quota', state, `${h.used} of ${h.limit} VPCs in use. The install needs 2 (one for MAT, one for the temporary builder).${state === 'fail' ? ' Request an increase in Service Quotas.' : ''}`);
  });

  await run('eip', 'Elastic IP quota', async () => {
    const addrs = await ec2.send(new DescribeAddressesCommand({}));
    const h = await quotaHeadroom(target, 'ec2', 'L-0263D0A3', (addrs.Addresses || []).length);
    const state = h.free >= 2 ? 'ok' : 'fail';
    add('eip', 'Elastic IP quota', state, `${h.used} of ${h.limit} Elastic IPs in use. MAT needs 2.${state === 'fail' ? ' Request an increase in Service Quotas.' : ''}`);
  });

  await run('bedrock', 'Bedrock model', async () => {
    const br = new BedrockClient(cfg(target));
    const isProfile = /^(global|us|eu|apac|jp|au|ca|us-gov)\./.test(model || '');
    try {
      if (isProfile) await br.send(new GetInferenceProfileCommand({ inferenceProfileIdentifier: model }));
      else await br.send(new GetFoundationModelCommand({ modelIdentifier: model }));
      add('bedrock', 'Bedrock model', 'ok', `${model} is available in this Region.`);
    } catch (e) {
      if (e?.name === 'ResourceNotFoundException' || e?.name === 'ValidationException') {
        add('bedrock', 'Bedrock model', 'warn', `${model} was not found in this Region. Check the model id and that access is enabled in Amazon Bedrock.`);
      } else throw e;
    }
  });

  const stackState = async (name) => {
    try {
      const r = await cfn.send(new DescribeStacksCommand({ StackName: name }));
      return r.Stacks?.[0]?.StackStatus || null;
    } catch (e) {
      if (/does not exist/i.test(e?.message || '')) return null;
      throw e;
    }
  };

  await run('cdk', 'Account preparation', async () => {
    const s = await stackState('CDKToolkit');
    add('cdk', 'Account preparation', s ? 'ok' : 'info', s ? 'This account and Region are already prepared for deployments.' : 'Not prepared yet. The installer does this for you.');
  });

  await run('existing', 'Existing install', async () => {
    const builder = await stackState(STACK);
    const mat = await stackState(MAT_STACK);
    if (builder && !/DELETE_COMPLETE/.test(builder)) {
      const kind = leftoverKind(builder);
      const text = {
        running: 'An earlier install is still running in this Region. Follow it to see how it is going, or stop it and remove it to start again.',
        done: 'An earlier install finished but its temporary build server is still here. Remove it to start a new install. MAT itself stays as it is.',
        failed: 'An earlier install did not finish and left its temporary build server behind. Remove it to start again.',
        deleting: 'An earlier install is being removed right now. This usually takes 3 to 5 minutes, then you can start again.',
        stuck: 'An earlier attempt to remove the leftover install did not finish. Try removing it again.',
      }[kind];
      checks.push({ id: 'existing', label: 'Existing install', state: kind === 'deleting' ? 'wait' : 'fail', detail: text, leftover: kind });
    } else if (mat) {
      add('existing', 'Existing install', 'warn', 'MAT is already installed here. Installing again updates it with these settings.');
    } else {
      add('existing', 'Existing install', 'ok', 'No existing MAT install in this Region.');
    }
  });

  const ready = !checks.some((c) => c.state === 'fail' || c.leftover);
  return { checks, ready, account: who.account };
}

export async function offeredAzs(target, type) {
  const ec2 = new EC2Client(cfg(target));
  const r = await ec2.send(new DescribeInstanceTypeOfferingsCommand({
    LocationType: 'availability-zone',
    Filters: [{ Name: 'instance-type', Values: [type] }],
  }));
  return (r.InstanceTypeOfferings || []).map((o) => o.Location).sort();
}

async function specs(target, types) {
  const ec2 = new EC2Client(cfg(target));
  const out = {};
  const r = await ec2.send(new DescribeInstanceTypesCommand({ InstanceTypes: types }));
  for (const t of r.InstanceTypes || []) out[t.InstanceType] = { vcpu: t.VCpuInfo?.DefaultVCpus || 0, mem: (t.MemoryInfo?.SizeInMiB || 0) / 1024 };
  return out;
}

// Ranks the types we are allowed to use by how close they are to `failed`,
// never smaller, and keeps only those offered in this Region.
const SCOPE_LABEL = { global: 'Global', us: 'US', eu: 'EU', apac: 'Asia Pacific', jp: 'Japan', au: 'Australia', ca: 'Canada', 'us-gov': 'GovCloud' };

// Text models the user can pick in this Region: cross-Region inference profiles
// first, then models that can be called directly. Anthropic first, newest first.
export async function listModels(target) {
  const br = new BedrockClient(cfg(target));
  const fm = (await br.send(new ListFoundationModelsCommand({ byOutputModality: 'TEXT' }))).modelSummaries || [];
  const text = new Map(fm.filter((m) => (m.modelLifecycle?.status || 'ACTIVE') === 'ACTIVE').map((m) => [m.modelId, m]));

  const profiles = [];
  let nextToken;
  for (let page = 0; page < 5; page++) {
    const r = await br.send(new ListInferenceProfilesCommand({ typeEquals: 'SYSTEM_DEFINED', maxResults: 1000, nextToken }));
    profiles.push(...(r.inferenceProfileSummaries || []));
    nextToken = r.nextToken;
    if (!nextToken) break;
  }

  const options = [];
  const seen = new Set();
  for (const p of profiles) {
    if (p.status && p.status !== 'ACTIVE') continue;
    const id = p.inferenceProfileId;
    const scope = (id.match(/^([a-z-]+)\./) || [])[1];
    const base = id.slice(scope ? scope.length + 1 : 0);
    const m = text.get(base);
    if (!m || seen.has(id)) continue;
    seen.add(id);
    options.push({ id, base, name: m.modelName || base, provider: m.providerName || 'Other', where: SCOPE_LABEL[scope] ? `${SCOPE_LABEL[scope]} routing` : 'Cross-Region' });
  }
  for (const m of text.values()) {
    if (!(m.inferenceTypesSupported || []).includes('ON_DEMAND') || seen.has(m.modelId)) continue;
    seen.add(m.modelId);
    options.push({ id: m.modelId, base: m.modelId, name: m.modelName || m.modelId, provider: m.providerName || 'Other', where: 'This Region only' });
  }

  const scopeRank = (o) => (o.where.startsWith('Global') ? 0 : o.where === 'This Region only' ? 2 : 1);
  options.sort((a, b) => (a.provider === 'Anthropic' ? 0 : 1) - (b.provider === 'Anthropic' ? 0 : 1)
    || a.provider.localeCompare(b.provider)
    || b.base.localeCompare(a.base, undefined, { numeric: true })
    || scopeRank(a) - scopeRank(b));
  const recommended = options.find((o) => /anthropic\.claude-sonnet/.test(o.id) && o.where.startsWith('Global'))
    || options.find((o) => /anthropic\.claude-sonnet/.test(o.id))
    || options.find((o) => o.provider === 'Anthropic') || options[0];
  return { options, recommended: recommended?.id || '' };
}

export async function alternatives(target, kind, failed) {
  const pool = kind === 'builder' ? BUILDER_TYPES : SERVER_TYPES;
  if (!TYPE_RE.test(failed || '')) throw userError('Unknown instance type.');
  const ec2 = new EC2Client(cfg(target));
  const offers = await ec2.send(new DescribeInstanceTypeOfferingsCommand({
    LocationType: 'availability-zone',
    Filters: [{ Name: 'instance-type', Values: [...new Set([...pool, failed])] }],
  }));
  const zonesByType = {};
  for (const o of offers.InstanceTypeOfferings || []) (zonesByType[o.InstanceType] ||= []).push(o.Location);
  const candidates = pool.filter((t) => t !== failed && zonesByType[t]?.length);
  if (!candidates.length) return { failed, options: [] };
  const spec = await specs(target, [...new Set([...candidates, failed])]);
  const base = spec[failed] || { vcpu: 2, mem: 8 };
  const family = failed.split('.')[0];
  const ranked = candidates
    .filter((t) => spec[t] && spec[t].vcpu >= base.vcpu && spec[t].mem >= base.mem)
    .map((t) => ({
      type: t,
      vcpu: spec[t].vcpu,
      memGiB: spec[t].mem,
      zones: zonesByType[t].length,
      score: Math.abs(Math.log2(spec[t].vcpu / base.vcpu)) + Math.abs(Math.log2(spec[t].mem / base.mem)) + (t.split('.')[0] === family ? 0 : 0.1) - zonesByType[t].length * 0.001,
    }))
    .sort((a, b) => a.score - b.score)
    .slice(0, 3)
    .map(({ score, ...o }) => ({ ...o, bigger: o.vcpu > base.vcpu || o.memGiB > base.mem }));
  return { failed, failedSpec: { vcpu: base.vcpu, memGiB: base.mem }, options: ranked };
}

// Applies the person's choice. For MAT's server the waiting build server picks
// it up; for the build server itself the install is started again with it.
export async function decide(target, kind, choice) {
  if (choice === 'cancel') {
    if (kind === 'server') {
      const ssm = new SSMClient(cfg(target));
      await ssm.send(new PutParameterCommand({ Name: DECISION_PARAM, Value: 'cancel', Type: 'String', Overwrite: true }));
    }
    return { ok: true, cancelled: true };
  }
  const pool = kind === 'builder' ? BUILDER_TYPES : SERVER_TYPES;
  if (!pool.includes(choice)) throw userError('That instance type is not one the installer can use.');
  if (kind === 'server') {
    const ssm = new SSMClient(cfg(target));
    await ssm.send(new PutParameterCommand({ Name: DECISION_PARAM, Value: `use:${choice}`, Type: 'String', Overwrite: true }));
    return { ok: true };
  }
  return relaunchBuilder(target, choice);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function stackOrNull(cfn, name) {
  try {
    return (await cfn.send(new DescribeStacksCommand({ StackName: name }))).Stacks?.[0] || null;
  } catch (e) {
    if (/does not exist/i.test(e?.message || '')) return null;
    throw e;
  }
}

export async function relaunchBuilder(target, builderType, { pollMs = 5000 } = {}) {
  const cfn = new CloudFormationClient(cfg(target));
  let stack = await stackOrNull(cfn, STACK);
  if (!stack) throw userError('The earlier install is gone. Start a new install.');
  const params = Object.fromEntries((stack.Parameters || []).map((p) => [p.ParameterKey, p.ParameterValue]));
  const keep = stack.DisableRollback === true;
  for (let i = 0; i < 120 && /_IN_PROGRESS$/.test(stack.StackStatus); i++) {
    await sleep(pollMs);
    stack = await stackOrNull(cfn, STACK);
    if (!stack) break;
  }
  if (stack) {
    await cfn.send(new DeleteStackCommand({ StackName: STACK }));
    for (let i = 0; i < 120; i++) {
      await sleep(pollMs);
      const s = await stackOrNull(cfn, STACK);
      if (!s || s.StackStatus === 'DELETE_COMPLETE') break;
      if (s.StackStatus === 'DELETE_FAILED') throw userError('Could not clear the failed build server. Remove it and start again.');
    }
  }
  const zones = await offeredAzs(target, builderType);
  const prev = params.BuilderAz || '';
  const az = zones.find((z) => z !== prev) || zones[0] || '';
  const { BuilderImageId, ...rest } = params;
  return launch(target, { ...pick(rest), BuilderInstanceType: builderType, BuilderAz: az }, { keepOnFailure: keep });
}

const pick = (p) => Object.fromEntries(Object.keys(FIELDS).filter((k) => k in p).map((k) => [k, p[k]]));

export async function launch(target, params, { keepOnFailure = false } = {}) {
  const body = await readFile(TEMPLATE_PATH, 'utf8');
  const cfn = new CloudFormationClient(cfg(target));
  if (!params.BuilderInstanceType) params = { ...params, BuilderInstanceType: BUILDER_DEFAULT };
  if (params.BuilderAz === undefined) {
    try { params = { ...params, BuilderAz: (await offeredAzs(target, params.BuilderInstanceType))[0] || '' }; } catch { params = { ...params, BuilderAz: '' }; }
  }
  const r = await cfn.send(new CreateStackCommand({
    StackName: STACK,
    TemplateBody: body,
    Capabilities: ['CAPABILITY_IAM'],
    OnFailure: keepOnFailure ? 'DO_NOTHING' : 'ROLLBACK',
    Parameters: Object.entries(params).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })),
    Tags: [{ Key: 'created-by', Value: 'mat-web-installer' }],
  }));
  return { stackId: r.StackId };
}

// The install steps, in order. Keys match the `step <key>` markers the build
// server writes into its log and into the status parameter.
export const STEPS = [
  ['server', 'Start a temporary build server in your account'],
  ['tools', 'Install build tools'],
  ['node', 'Install Node.js'],
  ['download', 'Download MAT'],
  ['prepare', 'Prepare your account'],
  ['build', 'Build MAT'],
  ['deploy', 'Deploy MAT to your account'],
  ['done', 'MAT is ready'],
];
export const PHASE_NAMES = STEPS.map((p) => p[1]);
const stepIndex = (key) => STEPS.findIndex(([k]) => k === key);

// Plain words for what the setup is doing before the build server's own log starts.
const SETUP_NAMES = {
  'AWS::EC2::VPC': 'Network',
  'AWS::EC2::InternetGateway': 'Internet access',
  'AWS::EC2::VPCGatewayAttachment': 'Internet access',
  'AWS::EC2::Subnet': 'Network',
  'AWS::EC2::RouteTable': 'Network routes',
  'AWS::EC2::Route': 'Network routes',
  'AWS::EC2::SubnetRouteTableAssociation': 'Network routes',
  'AWS::EC2::SecurityGroup': 'Firewall',
  'AWS::IAM::Role': 'Permissions',
  'AWS::IAM::InstanceProfile': 'Permissions',
  'AWS::EC2::Instance': 'Build server',
  'AWS::CloudFormation::WaitConditionHandle': 'Progress reporting',
  'AWS::CloudFormation::WaitCondition': 'Waiting for MAT to finish',
};
const SETUP_STATES = {
  CREATE_IN_PROGRESS: 'starting',
  CREATE_COMPLETE: 'ready',
  CREATE_FAILED: 'failed',
  DELETE_IN_PROGRESS: 'removing',
  DELETE_COMPLETE: 'removed',
  DELETE_FAILED: 'could not be removed',
};

export async function status(target) {
  const cfn = new CloudFormationClient(cfg(target));
  let stack;
  try {
    stack = (await cfn.send(new DescribeStacksCommand({ StackName: STACK }))).Stacks?.[0];
  } catch (e) {
    if (/does not exist/i.test(e?.message || '')) return { exists: false };
    throw e;
  }
  const created = stack.CreationTime ? new Date(stack.CreationTime) : null;

  let key = '';
  let text = '';
  try {
    const ssm = new SSMClient(cfg(target));
    const p = (await ssm.send(new GetParameterCommand({ Name: STATUS_PARAM }))).Parameter;
    if (p && (!created || new Date(p.LastModifiedDate) >= created)) [key, text = ''] = String(p.Value || '').split('|');
  } catch {
    key = '';
  }

  const events = (await cfn.send(new DescribeStackEventsCommand({ StackName: STACK }))).StackEvents || [];
  const problems = events
    .filter((e) => /FAILED/.test(e.ResourceStatus || '') && e.ResourceStatusReason && !/cancelled/i.test(e.ResourceStatusReason))
    .slice(0, 3)
    .map((e) => e.ResourceStatusReason);
  const setup = events
    .filter((e) => SETUP_NAMES[e.ResourceType] && SETUP_STATES[e.ResourceStatus])
    .reverse()
    .map((e) => ({
      ts: new Date(e.Timestamp).getTime(),
      m: `${SETUP_NAMES[e.ResourceType]}: ${SETUP_STATES[e.ResourceStatus]}${/FAILED/.test(e.ResourceStatus) && e.ResourceStatusReason ? ` (${e.ResourceStatusReason})` : ''}`,
    }));

  const outputs = Object.fromEntries((stack.Outputs || []).map((o) => [o.OutputKey, o.OutputValue]));
  const st = stack.StackStatus;
  let state = 'running';
  if (st === 'CREATE_COMPLETE') state = 'done';
  else if (/ROLLBACK|FAILED/.test(st)) state = 'failed';
  else if (/^DELETE_IN_PROGRESS/.test(st)) state = 'deleting';

  let needDecision = null;
  if (key === 'capacity' && state === 'running') needDecision = { kind: 'server', type: text };
  const builderParam = (stack.Parameters || []).find((p) => p.ParameterKey === 'BuilderInstanceType')?.ParameterValue || BUILDER_DEFAULT;
  const builderCapacity = events.some((e) => e.ResourceType === 'AWS::EC2::Instance' && /FAILED/.test(e.ResourceStatus || '') && CAPACITY_RE.test(e.ResourceStatusReason || ''));
  if (state === 'failed' && builderCapacity) needDecision = { kind: 'builder', type: builderParam, settled: !/_IN_PROGRESS$/.test(st) };
  if (key === 'capacity') key = 'deploy';

  let phase = Math.max(0, stepIndex(key));
  if (state === 'done') phase = STEPS.length - 1;

  return {
    exists: true,
    stackStatus: st,
    leftover: leftoverKind(st),
    state,
    phase,
    steps: STEPS.map(([k, name]) => ({ key: k, name })),
    phases: PHASE_NAMES,
    builder: key === 'failed' ? text : '',
    startedAt: created?.toISOString() || null,
    matUrl: matUrl(outputs.MatUrl) || (state === 'done' ? await matStackUrl(cfn) : ''),
    problems,
    setup,
    needDecision,
  };
}

// Reads MAT's own address from MAT's stack, for installs whose address the installer missed.
async function matStackUrl(cfn) {
  try {
    const m = (await cfn.send(new DescribeStacksCommand({ StackName: 'mat' }))).Stacks?.[0];
    const o = (m?.Outputs || []).find((x) => /^maturl/i.test(x.OutputKey || ''));
    return matUrl(o?.OutputValue);
  } catch {
    return '';
  }
}

// MAT reports a bare load balancer name (no https://) when no custom domain is set.
// Accept that or a full https address, and nothing else.
export function matUrl(v) {
  const u = String(v || '').trim();
  if (/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/\S*)?$/.test(u)) return u;
  if (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(u)) return 'https://' + u;
  return '';
}

// Reads the build server's live log from CloudWatch Logs. Pass back `next`
// to get only new lines. Returns waiting: true until the log exists.
export async function logs(target, next) {
  const cfn = new CloudFormationClient(cfg(target));
  let instanceId;
  try {
    const r = await cfn.send(new DescribeStackResourceCommand({ StackName: STACK, LogicalResourceId: 'Builder' }));
    instanceId = r.StackResourceDetail?.PhysicalResourceId;
  } catch {
    instanceId = '';
  }
  if (!instanceId || !/^i-[0-9a-f]+$/.test(instanceId)) return { waiting: true, events: [], next: null };

  const cwl = new CloudWatchLogsClient(cfg(target));
  const events = [];
  let token = typeof next === 'string' && next ? next : undefined;
  try {
    for (let page = 0; page < 5; page++) {
      const r = await cwl.send(new GetLogEventsCommand({
        logGroupName: LOG_GROUP,
        logStreamName: instanceId,
        startFromHead: true,
        nextToken: token,
        limit: 5000,
      }));
      for (const e of r.events || []) events.push({ ts: e.timestamp, m: String(e.message ?? '').replace(/\r/g, '').slice(0, 4000) });
      const same = r.nextForwardToken === token;
      token = r.nextForwardToken;
      if (same || !(r.events || []).length) break;
    }
  } catch (e) {
    if (e?.name === 'ResourceNotFoundException') return { waiting: true, events: [], next: null };
    throw e;
  }
  return { waiting: false, events, next: token || null, instanceId };
}

export function leftoverKind(st) {
  if (st === 'DELETE_FAILED') return 'stuck';
  if (/^DELETE_IN_PROGRESS/.test(st)) return 'deleting';
  if (st === 'CREATE_COMPLETE') return 'done';
  if (/ROLLBACK|FAILED/.test(st)) return 'failed';
  return 'running';
}

export async function removeBuilder(target) {
  const cfn = new CloudFormationClient(cfg(target));
  await cfn.send(new DeleteStackCommand({ StackName: STACK }));
  return { ok: true };
}
