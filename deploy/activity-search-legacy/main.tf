terraform {
  required_version = ">= 1.6"
  cloud {
    organization = "dofek"
    workspaces {
      name = "dofek-activity-search-legacy"
    }
  }
  required_providers {
    aiven = {
      source  = "aiven/aiven"
      version = "4.66.0"
    }
    opensearch = {
      source  = "opensearch-project/opensearch"
      version = "2.6.0"
    }
    infisical = {
      source  = "infisical/infisical"
      version = "0.20.12"
    }
  }
}

provider "infisical" {}

locals {
  infisical_project_id = "54712f56-98a9-4531-9e97-0b588d2e5a88"
}
