const core = require('@actions/core');
const github = require('@actions/github');
const {
  ECR,
  DescribeRepositoriesCommand,
  CreateRepositoryCommand,
  PutLifecyclePolicyCommand,
  SetRepositoryPolicyCommand
} = require('@aws-sdk/client-ecr');

const ecr = new ECR();

// Set on every repository this action creates (IE-79188): the policy of the
// "ECRs lifecycle Policy" PCR, Phase 2 (IE-77580).
const DEFAULT_LIFECYCLE_POLICY = {
  "rules": [
    {
      "rulePriority": 1,
      "description": "Expire untagged images older than 7 days",
      "selection": {
        "tagStatus": "untagged",
        "countType": "sinceImagePushed",
        "countUnit": "days",
        "countNumber": 7
      },
      "action": { "type": "expire" }
    },
    {
      "rulePriority": 2,
      "description": "Keep the 300 most recently pushed tagged images",
      "selection": {
        "tagStatus": "tagged",
        "tagPatternList": ["*"],
        "countType": "imageCountMoreThan",
        "countNumber": 300
      },
      "action": { "type": "expire" }
    }
  ]
};

// Returns the lifecycle policy text to set on a new repository, or null for 'none'.
// Throws if the input is neither empty, 'none' nor a JSON object with a non-empty
// "rules" array. ECR checks the rules themselves when the policy is set.
const lifecyclePolicyText = (input) => {
  const value = (input || '').trim();
  if (value === '') return JSON.stringify(DEFAULT_LIFECYCLE_POLICY);
  if (value.toLowerCase() === 'none') return null;
  const policy = JSON.parse(value);
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)
      || !Array.isArray(policy.rules) || policy.rules.length === 0) {
    throw new Error('expected a JSON object with a non-empty "rules" array');
  }
  return value;
};

const executeGitHubAction = async () => {
  const ecrRepoName = core.getInput('ecr-name') || github.context.payload.repository.name;
  const pullAccountIds = core.getInput('pull-account-ids') || '';
  const allowOrgPull = core.getInput('allow-org-pull') === 'true';
  const orgId = core.getInput('org-id') || '';
  const lifecycleInput = (core.getInput('lifecycle-policy') || '').trim();
  let wantedEcrRepo;
  let policyText;

  if (allowOrgPull && !orgId) {
    core.setFailed("'org-id' is required when 'allow-org-pull' is true.");
    return;
  }

  try {
    policyText = lifecyclePolicyText(lifecycleInput);
  } catch (error) {
    core.setFailed(`'lifecycle-policy' must be empty, 'none' or a JSON lifecycle policy: ${error.message}`);
    return;
  }

  try {
    core.info(`Checking ECR repo '${ecrRepoName}'.`);
    wantedEcrRepo = await ecr.send(new DescribeRepositoriesCommand({ repositoryNames: [ecrRepoName] }))
    wantedEcrRepo = wantedEcrRepo.repositories[0];

    core.info(`ECR repo '${ecrRepoName}' already exists.`);
    if (lifecycleInput !== '' && policyText !== null) {
      core.info("'lifecycle-policy' is not applied: the action sets a lifecycle policy only on a repository it creates.");
    }
  } catch (error) {
    if (error.name !== 'RepositoryNotFoundException') {
      throw error;
    }

    core.info(`ECR repo '${ecrRepoName}' does not exist.`);
    const tags = [ { "Key": "c-service", "Value": ecrRepoName }];
    wantedEcrRepo = await createNewEcrRepo(ecrRepoName, tags);
    wantedEcrRepo = wantedEcrRepo.repository;
    await setLifecyclePolicy(ecrRepoName, policyText);
  }

  await updateRepositoryPolicyIfRequired(ecrRepoName, pullAccountIds, allowOrgPull, orgId);

  core.setOutput('ecr-name', wantedEcrRepo.repositoryName);
  core.setOutput('ecr-arn', wantedEcrRepo.repositoryArn);
  core.setOutput('ecr-uri', wantedEcrRepo.repositoryUri);
};

const createNewEcrRepo = async (repoName, tags) => {
  core.info(`Create new ECR repo '${repoName}'.`);

  const params = {
    "repositoryName": repoName,
    "imageScanningConfiguration": {
      "scanOnPush": false
    },
    "tags": tags
  };
  return await ecr.send(new CreateRepositoryCommand(params));
};

// Only for repositories this action creates; existing ones keep their policy.
// A failure is a warning, not an error, so that a role without
// ecr:PutLifecyclePolicy doesn't break the build. ECR also reports a policy it
// rejects as an error (InvalidParameterException), so that ends up here too.
const setLifecyclePolicy = async (repoName, policyText) => {
  if (policyText === null) {
    core.info(`No lifecycle policy set on '${repoName}', because 'lifecycle-policy' is 'none'.`);
    return;
  }

  core.info(`Set lifecycle policy on new ECR repo '${repoName}':`);
  core.info(policyText);
  try {
    await ecr.send(new PutLifecyclePolicyCommand({ repositoryName: repoName, lifecyclePolicyText: policyText }));
  } catch (error) {
    core.warning(`Could not set the lifecycle policy on '${repoName}', so it keeps every image. Later runs don't retry, because the repository now exists. ${error.name}: ${error.message}`);
  }
};

const buildOrgPolicy = (orgId) => ({
  "Version": "2008-10-17",
  "Statement": [
    {
      "Sid": "AllowOrgWidePull",
      "Effect": "Allow",
      "Principal": "*",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:BatchGetImage",
        "ecr:GetDownloadUrlForLayer"
      ],
      "Condition": {
        "StringEquals": {
          "aws:PrincipalOrgID": orgId
        }
      }
    },
    {
      "Sid": "LambdaECRImageRetrievalPolicy",
      "Effect": "Allow",
      "Principal": { "Service": "lambda.amazonaws.com" },
      "Action": [
        "ecr:BatchGetImage",
        "ecr:DeleteRepositoryPolicy",
        "ecr:GetDownloadUrlForLayer",
        "ecr:GetRepositoryPolicy",
        "ecr:SetRepositoryPolicy"
      ],
      "Condition": {
        "StringEquals": {
          "aws:PrincipalOrgID": orgId
        }
      }
    }
  ]
});

const buildAccountPolicy = (pullAccountIds) => {
  const principals = pullAccountIds.split(',').map((id) => `arn:aws:iam::${id.trim()}:root`);
  principals.sort();

  const lambdaSourceArns = pullAccountIds.split(',').map((id) => `arn:aws:lambda:eu-west-1:${id.trim()}:function:*`);
  lambdaSourceArns.sort();

  return {
    policy: {
      "Version": "2008-10-17",
      "Statement": [
        {
          "Sid": "AllowCrossAccountPull",
          "Effect": "Allow",
          "Principal": { "AWS": principals },
          "Action": [
            "ecr:BatchCheckLayerAvailability",
            "ecr:BatchGetImage",
            "ecr:GetDownloadUrlForLayer"
          ]
        },
        {
          "Sid": "LambdaECRImageRetrievalPolicy",
          "Effect": "Allow",
          "Principal": { "Service": "lambda.amazonaws.com" },
          "Action": [
            "ecr:BatchGetImage",
            "ecr:DeleteRepositoryPolicy",
            "ecr:GetDownloadUrlForLayer",
            "ecr:GetRepositoryPolicy",
            "ecr:SetRepositoryPolicy"
          ],
          "Condition": {
            "StringLike": { "aws:sourceArn": lambdaSourceArns }
          }
        }
      ]
    },
    principals
  };
};

const updateRepositoryPolicyIfRequired = async (repoName, pullAccountIds, allowOrgPull, orgId) => {
  let policy;
  let shouldApply;

  if (allowOrgPull) {
    policy = buildOrgPolicy(orgId);
    shouldApply = true;
  } else {
    const { policy: accountPolicy, principals } = buildAccountPolicy(pullAccountIds);
    policy = accountPolicy;
    shouldApply = principals.length > 0;
  }

  if (!shouldApply) return;

  const newPolicyText = JSON.stringify(policy);
  let updateRepositoryPolicy = false;

  try {
    const r = await ecr.getRepositoryPolicy({ repositoryName: repoName });
    if (JSON.stringify(JSON.parse(r.policyText)) !== newPolicyText) {
      updateRepositoryPolicy = true;
    }
  } catch (error) {
    if (error.name !== 'RepositoryPolicyNotFoundException') throw error;
    updateRepositoryPolicy = true;
  }

  if (updateRepositoryPolicy) {
    core.info(`Set policy permission to ECR repo '${repoName}':`);
    core.info(newPolicyText);
    await ecr.send(new SetRepositoryPolicyCommand({ repositoryName: repoName, policyText: newPolicyText }));
  }
}

module.exports = {
  executeGitHubAction,
  DEFAULT_LIFECYCLE_POLICY,
  lifecyclePolicyText,
  buildOrgPolicy,
  buildAccountPolicy,
};

/* istanbul ignore if */
if (process.env.NODE_ENV !== 'test') {
  executeGitHubAction();
}
