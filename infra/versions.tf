terraform {
  required_version = ">= 1.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }

  # Backend local de proposito: e um projeto de portfolio com um operador so.
  # Em time, isso vira S3 + DynamoDB para lock. Trocar aqui nao muda mais nada.
  backend "local" {}
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project   = var.project_name
      ManagedBy = "terraform"
      Repo      = var.github_repository
    }
  }
}
