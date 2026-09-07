output "server_url" {
  description = "URL publica do servidor. E o valor de VITE_SERVER_URL no Vercel."
  value       = "https://${aws_cloudfront_distribution.server.domain_name}"
}

output "ecr_repository" {
  description = "Nome do repositorio ECR (secret ECR_REPOSITORY)."
  value       = aws_ecr_repository.server.name
}

output "deploy_role_arn" {
  description = "Role assumida pelo GitHub Actions (secret AWS_DEPLOY_ROLE_ARN)."
  value       = aws_iam_role.deploy.arn
}

output "ecs_cluster" {
  description = "Nome do cluster (secret ECS_CLUSTER)."
  value       = aws_ecs_cluster.main.name
}

output "ecs_service" {
  description = "Nome do service (secret ECS_SERVICE)."
  value       = aws_ecs_service.server.name
}

output "dashboard_url" {
  description = "Dashboard de observabilidade no CloudWatch."
  value       = "https://${var.aws_region}.console.aws.amazon.com/cloudwatch/home?region=${var.aws_region}#dashboards:name=${aws_cloudwatch_dashboard.main.dashboard_name}"
}

# Cole isto nos secrets do repositorio no GitHub de uma vez so.
output "github_secrets" {
  description = "Secrets que o workflow espera."
  value = {
    AWS_DEPLOY_ROLE_ARN = aws_iam_role.deploy.arn
    AWS_REGION          = var.aws_region
    AWS_ACCOUNT_ID      = data.aws_caller_identity.current.account_id
    ECR_REPOSITORY      = aws_ecr_repository.server.name
    ECS_CLUSTER         = aws_ecs_cluster.main.name
    ECS_SERVICE         = aws_ecs_service.server.name
    ECS_TASK_FAMILY     = local.task_family
    ECS_CONTAINER_NAME  = local.container_name
  }
}
