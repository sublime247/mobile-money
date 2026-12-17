# Mobile Money – Terraform Infrastructure

Infrastructure as Code for provisioning the Mobile Money platform on AWS.

## Architecture

```
Internet → ALB (public subnets) → ECS Fargate (private subnets) → RDS PostgreSQL 16
                                                                  → ElastiCache Redis 7
```

## Modules

| Module             | Purpose                                                 |
| ------------------ | ------------------------------------------------------- |
| `modules/vpc`      | VPC, public/private subnets, IGW, NAT, route tables     |
| `modules/security` | Security groups for ALB, app, database, Redis           |
| `modules/database` | RDS PostgreSQL 16 with encryption and automated backups |
| `modules/redis`    | ElastiCache Redis 7 replication group                   |
| `modules/web`      | ALB + ECS Fargate cluster with auto-scaling             |

## Prerequisites

- [Terraform](https://developer.hashicorp.com/terraform/install) >= 1.5
- AWS CLI configured with appropriate credentials
- Remote state bucket and lock table created once per AWS account (see [Remote State and Locking](#remote-state-and-locking))

## Quick Start

```bash
cd terraform

# 1. Copy and fill in your secrets
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars with your db_password and other values

# 2. Initialize Terraform (the remote state bucket and lock table must exist)
terraform init

# 3. Preview changes
terraform plan -var-file="environments/staging.tfvars"

# 4. Apply
terraform apply -var-file="environments/staging.tfvars"
```

## Remote State and Locking

State is stored in S3 and locked through DynamoDB, as configured in the
`backend "s3"` block of `main.tf`:

| Setting          | Value                          | Purpose                                            |
| ---------------- | ------------------------------ | -------------------------------------------------- |
| `bucket`         | `mobile-money-terraform-state` | Versioned, encrypted, private bucket holding state |
| `key`            | `global/terraform.tfstate`     | Object path of the state file                      |
| `region`         | `us-east-1`                    | Region of the bucket and the lock table            |
| `encrypt`        | `true`                         | Server-side encryption of the state object         |
| `dynamodb_table` | `mobile-money-terraform-locks` | Lock table; partition key `LockID` of type string  |

Backend settings cannot use variables. To use other names (S3 bucket names are
globally unique), override them at init time and change the matching
`remote_state_*` locals in `main.tf`.

### 1. Bootstrap (once per AWS account)

`terraform init` needs the bucket and table to exist, so create them first:

```bash
export AWS_REGION=us-east-1
STATE_BUCKET=mobile-money-terraform-state
LOCK_TABLE=mobile-money-terraform-locks

# Outside us-east-1, also pass:
#   --create-bucket-configuration LocationConstraint=$AWS_REGION
aws s3api create-bucket --bucket "$STATE_BUCKET"

aws s3api put-bucket-versioning --bucket "$STATE_BUCKET" \
  --versioning-configuration Status=Enabled

aws s3api put-bucket-encryption --bucket "$STATE_BUCKET" \
  --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

aws s3api put-public-access-block --bucket "$STATE_BUCKET" \
  --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

aws dynamodb create-table --table-name "$LOCK_TABLE" \
  --attribute-definitions AttributeName=LockID,AttributeType=S \
  --key-schema AttributeName=LockID,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST
aws dynamodb wait table-exists --table-name "$LOCK_TABLE"
```

### 2. Initialize and adopt the state resources

`main.tf` also declares the bucket and table (with `prevent_destroy`), so import
them before the first apply. Otherwise Terraform tries to create them again:

```bash
terraform init

VARS="-var-file=environments/staging.tfvars"
terraform import $VARS aws_s3_bucket.terraform_state mobile-money-terraform-state
terraform import $VARS aws_dynamodb_table.terraform_locks mobile-money-terraform-locks
```

### 3. Keep one state file per environment

The default `key` is shared. Applying `staging.tfvars` and then
`production.tfvars` against the same state makes Terraform **replace** staging
with production. Give each environment its own key:

```bash
terraform init -reconfigure -backend-config="key=staging/terraform.tfstate"
terraform init -reconfigure -backend-config="key=prod/terraform.tfstate"
```

`-reconfigure` starts from whatever is stored at the new key. To move an
environment that already lives at `global/terraform.tfstate`, use
`terraform init -migrate-state -backend-config="key=..."` instead, and check that
`terraform plan` reports no unexpected changes. Repeat the imports above for each
new state file.

### Access

Operators and CI need:

- `s3:ListBucket` on the bucket, and `s3:GetObject` / `s3:PutObject` on the state keys
- `dynamodb:DescribeTable`, `dynamodb:GetItem`, `dynamodb:PutItem` and
  `dynamodb:DeleteItem` on the lock table

### Stuck locks

`Error acquiring the state lock` prints the lock ID and who holds it. If that run
has really ended (for example a cancelled CI job), release it with
`terraform force-unlock <LOCK_ID>`. Never use `-lock=false` for an apply.

## Variable Validation and Secrets

Invalid input fails at plan time:

| Variable      | Rule                                                                   |
| ------------- | ---------------------------------------------------------------------- |
| `project`     | 3-32 lowercase letters, digits or hyphens                              |
| `environment` | `dev`, `staging` or `prod`                                             |
| `aws_region`  | AWS region format, e.g. `us-east-1`                                    |
| `vpc_cidr`    | IPv4 CIDR from `/16` to `/20`, starting at its network address         |
| `az_count`    | 2 to 6                                                                 |
| `app_port`    | 1 to 65535                                                             |
| `db_username` | Starts with a letter; letters, digits and underscores only             |
| `db_password` | 8-128 characters without `/`, `@`, `"` or spaces; placeholder rejected |

`environment = "prod"` replaces the earlier `"production"`. Resource names, tags
and `NODE_ENV` still use `production`, so existing resources are not recreated.

`db_username`, `db_password`, and the database and Redis connection URLs are
marked `sensitive`, so plans and `terraform output` redact them. Sensitive values
are still stored **in plain text in the state file**, so limit who can read the
bucket. Prefer an environment variable to a file for the password:

```bash
export TF_VAR_db_password='...'
```

Read a redacted output explicitly with `terraform output -raw db_connection_url`.

Check formatting before committing:

```bash
terraform fmt -check -recursive
```

## Environments

Deploy identical stacks with different sizing:

```bash
# Staging — lean, single-AZ, minimal replicas
terraform apply -var-file="environments/staging.tfvars"

# Production — Multi-AZ database, Redis failover, more capacity
terraform apply -var-file="environments/production.tfvars"
```

## Key Outputs

After `terraform apply`, these values are available:

| Output             | Description                      |
| ------------------ | -------------------------------- |
| `alb_dns_name`     | ALB DNS — point your domain here |
| `db_endpoint`      | RDS PostgreSQL host:port         |
| `redis_endpoint`   | ElastiCache primary endpoint     |
| `ecs_cluster_name` | ECS cluster name                 |

```bash
terraform output alb_dns_name
terraform output db_endpoint
```

## Destroying Infrastructure

```bash
terraform destroy -var-file="environments/staging.tfvars"
```

> **Note**: Production RDS has `deletion_protection = true`. Disable it in the console before destroying.
