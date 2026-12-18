# ──────────────────────────────────────────────────────────────────────────────
# Mobile Money – Terraform Root Configuration
# Orchestrates all infrastructure modules in the correct dependency order:
#   VPC → Security Groups → Database + Redis → Web Cluster
# ──────────────────────────────────────────────────────────────────────────────

terraform {
  required_version = ">= 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  backend "s3" {
    bucket         = "mobile-money-terraform-state"
    key            = "global/terraform.tfstate"
    region         = "us-east-1"
    encrypt        = true
    dynamodb_table = "mobile-money-terraform-locks"
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = var.project
      Environment = local.environment_name
      ManagedBy   = "terraform"
    }
  }
}

locals {
  # The modules key resource names, NODE_ENV, deletion protection and log
  # retention off the long name "production". Translating here keeps existing
  # production resources in place when the input is the short "prod".
  environment_name = var.environment == "prod" ? "production" : var.environment

  remote_state_bucket_name     = "mobile-money-terraform-state"
  remote_state_lock_table_name = "mobile-money-terraform-locks"
  remote_state_key             = "global/terraform.tfstate"
}

resource "aws_s3_bucket" "terraform_state" {
  bucket = local.remote_state_bucket_name

  force_destroy = false

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_acl" "terraform_state" {
  bucket = aws_s3_bucket.terraform_state.id
  acl    = "private"
}

resource "aws_s3_bucket_server_side_encryption_configuration" "terraform_state" {
  bucket = aws_s3_bucket.terraform_state.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "terraform_state" {
  bucket = aws_s3_bucket.terraform_state.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "terraform_state" {
  bucket = aws_s3_bucket.terraform_state.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_dynamodb_table" "terraform_locks" {
  name         = local.remote_state_lock_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }

  lifecycle {
    prevent_destroy = true
  }
}

# ── 0b. S3 KYC Documents + Multi-Region Replication ───────────────────────
module "s3" {
  source = "./modules/s3"

  providers = {
    aws.replica = aws.replica
  }

  project             = var.project
  environment         = local.environment_name
  primary_bucket_name = var.kyc_s3_primary_bucket_name
  replica_bucket_name = var.kyc_s3_replica_bucket_name
}

# ── 1. Networking ──────────────────────────────────────────────────────────
module "vpc" {
  source = "./modules/vpc"

  project     = var.project
  environment = local.environment_name
  vpc_cidr    = var.vpc_cidr
  az_count    = var.az_count
}

# ── 2. Security Groups ────────────────────────────────────────────────────
module "security" {
  source = "./modules/security"

  project     = var.project
  environment = local.environment_name
  vpc_id      = module.vpc.vpc_id
  app_port    = var.app_port
}

# ── 3. Managed Database (RDS PostgreSQL) ──────────────────────────────────
module "database" {
  source = "./modules/database"

  project              = var.project
  environment          = local.environment_name
  private_subnet_ids   = module.vpc.private_subnet_ids
  security_group_id    = module.security.database_security_group_id
  db_instance_class    = var.db_instance_class
  db_allocated_storage = var.db_allocated_storage
  db_name              = var.db_name
  db_username          = var.db_username
  db_password          = var.db_password
  db_multi_az          = var.db_multi_az
}

# ── 4. Managed Redis (ElastiCache) ────────────────────────────────────────
module "redis" {
  source = "./modules/redis"

  project                  = var.project
  environment              = local.environment_name
  private_subnet_ids       = module.vpc.private_subnet_ids
  security_group_id        = module.security.redis_security_group_id
  redis_node_type          = var.redis_node_type
  redis_num_cache_clusters = var.redis_num_cache_clusters
}

# ── 5. Web Cluster (ECS Fargate + ALB) ────────────────────────────────────
module "web" {
  source = "./modules/web"

  project               = var.project
  environment           = local.environment_name
  vpc_id                = module.vpc.vpc_id
  public_subnet_ids     = module.vpc.public_subnet_ids
  private_subnet_ids    = module.vpc.private_subnet_ids
  alb_security_group_id = module.security.alb_security_group_id
  app_security_group_id = module.security.app_security_group_id
  app_port              = var.app_port
  container_image       = var.container_image
  task_cpu              = var.task_cpu
  task_memory           = var.task_memory
  desired_count         = var.desired_count
  max_count             = var.max_count
  database_url          = module.database.db_connection_url
  redis_url             = module.redis.redis_connection_url
  s3_bucket_name        = var.s3_bucket_name
}
