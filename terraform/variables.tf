# ──────────────────────────────────────────────────────────────────────────────
# Root Variables
# ──────────────────────────────────────────────────────────────────────────────

# ── General ────────────────────────────────────────────────────────────────
variable "project" {
  description = "Project name, used as prefix for all resource names"
  type        = string
  default     = "mobile-money"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", var.project))
    error_message = "The project must be 3-32 characters of lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "environment" {
  description = "Deployment environment (dev, staging, prod)"
  type        = string

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "The environment must be one of: dev, staging, prod."
  }
}

variable "aws_region" {
  description = "AWS region to deploy into"
  type        = string
  default     = "us-east-1"

  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", var.aws_region))
    error_message = "The aws_region must be a valid AWS region name, for example us-east-1 or eu-west-2."
  }
}

# ── Networking ─────────────────────────────────────────────────────────────
variable "vpc_cidr" {
  description = "CIDR block for the VPC"
  type        = string
  default     = "10.0.0.0/16"

  validation {
    condition     = can(regex("^[0-9.]+/(1[6-9]|20)$", var.vpc_cidr)) && can(cidrhost(var.vpc_cidr, 0))
    error_message = "The vpc_cidr must be an IPv4 CIDR block between /16 and /20, for example 10.0.0.0/16 (subnets are carved 8 bits smaller and AWS allows nothing below /28)."
  }

  validation {
    condition     = try(cidrsubnet(var.vpc_cidr, 0, 0) == var.vpc_cidr, false)
    error_message = "The vpc_cidr must start at its network address, for example 10.0.0.0/16 rather than 10.0.0.1/16."
  }
}

variable "az_count" {
  description = "Number of availability zones to use"
  type        = number
  default     = 2

  validation {
    condition     = contains([2, 3, 4, 5, 6], var.az_count)
    error_message = "The az_count must be a whole number between 2 and 6; the ALB and the RDS subnet group need at least two zones."
  }
}

# ── Application ────────────────────────────────────────────────────────────
variable "app_port" {
  description = "Port the application listens on"
  type        = number
  default     = 3000

  validation {
    condition     = var.app_port >= 1 && var.app_port <= 65535 && floor(var.app_port) == var.app_port
    error_message = "The app_port must be a whole number between 1 and 65535."
  }
}

variable "container_image" {
  description = "Docker image URI for the application"
  type        = string
  default     = "shantelpeters/mobile-money:latest"
}

variable "task_cpu" {
  description = "CPU units for each ECS task (256 = 0.25 vCPU)"
  type        = number
  default     = 256
}

variable "task_memory" {
  description = "Memory in MB for each ECS task"
  type        = number
  default     = 512
}

variable "desired_count" {
  description = "Desired number of running ECS tasks"
  type        = number
  default     = 2
}

variable "max_count" {
  description = "Maximum number of ECS tasks for auto-scaling"
  type        = number
  default     = 10
}

# ── Database ───────────────────────────────────────────────────────────────
variable "db_instance_class" {
  description = "RDS instance class"
  type        = string
  default     = "db.t3.micro"
}

variable "db_allocated_storage" {
  description = "Initial storage allocation in GB"
  type        = number
  default     = 20
}

variable "db_name" {
  description = "Name of the PostgreSQL database"
  type        = string
  default     = "mobilemoney_stellar"
}

variable "db_username" {
  description = "Database master username"
  type        = string
  default     = "mobilemoney"
  sensitive   = true

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9_]{0,62}$", var.db_username))
    error_message = "The db_username must start with a letter and contain at most 63 letters, digits or underscores."
  }
}

variable "db_password" {
  description = "Database master password"
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.db_password) >= 8 && length(var.db_password) <= 128 && can(regex("^[^/@\" ]+$", var.db_password))
    error_message = "The db_password must be 8-128 characters and must not contain '/', '@', double quotes or spaces (RDS restrictions)."
  }

  validation {
    condition     = !can(regex("REPLACE_WITH", var.db_password))
    error_message = "The db_password still has the placeholder value from terraform.tfvars.example."
  }
}

variable "db_multi_az" {
  description = "Enable Multi-AZ for the RDS instance"
  type        = bool
  default     = false
}

# ── Redis ──────────────────────────────────────────────────────────────────
variable "redis_node_type" {
  description = "ElastiCache Redis node type"
  type        = string
  default     = "cache.t3.micro"
}

variable "redis_num_cache_clusters" {
  description = "Number of Redis cache nodes (>1 enables automatic failover)"
  type        = number
  default     = 1
}

# ── S3 ─────────────────────────────────────────────────────────────────────
variable "s3_bucket_name" {
  description = "Legacy S3 bucket for KYC document uploads"
  type        = string
  default     = "mobile-money-kyc-documents"
}

variable "kyc_s3_primary_bucket_name" {
  description = "Primary S3 bucket name for KYC/dispute documents"
  type        = string
  default     = ""
}

variable "kyc_s3_replica_bucket_name" {
  description = "Replica S3 bucket name for KYC/dispute documents (failover region)"
  type        = string
  default     = ""
}
