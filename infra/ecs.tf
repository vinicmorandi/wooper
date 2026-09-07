locals {
  # O deploy do CI referencia a familia e o container por secret. Centralizar
  # os nomes aqui evita que os dois lados divirjam silenciosamente.
  task_family    = "${var.project_name}-server-task"
  container_name = "${var.project_name}-server"
}

resource "aws_cloudwatch_log_group" "server" {
  name              = "/ecs/${var.project_name}-server"
  retention_in_days = var.log_retention_days
}

resource "aws_ecs_cluster" "main" {
  name = "${var.project_name}-cluster"

  setting {
    name  = "containerInsights"
    value = "enabled" # metricas de CPU/memoria por service, sem instrumentar nada
  }
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name       = aws_ecs_cluster.main.name
  capacity_providers = ["FARGATE", "FARGATE_SPOT"]
}

resource "aws_ecs_task_definition" "server" {
  family                   = local.task_family
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.task_execution.arn

  container_definitions = jsonencode([
    {
      name      = local.container_name
      image     = "${aws_ecr_repository.server.repository_url}:${var.image_tag}"
      essential = true

      portMappings = [
        {
          containerPort = var.container_port
          protocol      = "tcp"
        }
      ]

      environment = [
        { name = "NODE_ENV", value = "production" },
        { name = "PORT", value = tostring(var.container_port) },
        { name = "CLIENT_ORIGIN", value = var.client_origin },
      ]

      # Tempo para o handler de SIGTERM avisar os sockets e sair sozinho.
      # Sem isso o ECS manda SIGKILL e as conexoes caem no braco.
      stopTimeout = 30

      # O processo nao escreve em disco. Se um dia precisar, monte um tmpfs
      # em vez de reabrir o filesystem inteiro.
      readonlyRootFilesystem = true

      linuxParameters = {
        initProcessEnabled = true # colhe processo zumbi se algum dia houver fork
      }

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.server.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "ecs"
        }
      }
    }
  ])
}

resource "aws_ecs_service" "server" {
  name            = "${var.project_name}-service"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.server.arn
  desired_count   = var.desired_count

  capacity_provider_strategy {
    capacity_provider = var.use_fargate_spot ? "FARGATE_SPOT" : "FARGATE"
    weight            = 1
  }

  network_configuration {
    subnets          = data.aws_subnets.default.ids
    security_groups  = [aws_security_group.task.id]
    assign_public_ip = true # ver o trade-off do NAT em network.tf
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.server.arn
    container_name   = local.container_name
    container_port   = var.container_port
  }

  # Com uma task so, 100/0 significa derrubar antes de subir - alguns segundos
  # de indisponibilidade a cada deploy. E o preco de nao pagar duas tasks;
  # com desired_count >= 2 isso vira rolling update de verdade.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true # imagem que nao passa no healthcheck volta sozinha
  }

  health_check_grace_period_seconds = 30

  # Quem registra revisao nova da task definition e o deploy do CI, a cada
  # commit. Sem ignorar isso, o proximo `terraform apply` reverteria a imagem
  # em producao para a tag do state - um rollback silencioso.
  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }

  depends_on = [aws_lb_listener.http]
}
