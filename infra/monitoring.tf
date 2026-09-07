resource "aws_sns_topic" "alarms" {
  name = "${var.project_name}-alarms"
}

resource "aws_sns_topic_subscription" "alarms_email" {
  count = var.alarm_email == "" ? 0 : 1

  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

locals {
  # Namespace das metricas que o proprio servidor emite via EMF (log estruturado
  # que o CloudWatch converte em metrica). Ver server/src/metrics.js.
  app_namespace = "Wooper"

  alarm_actions = [aws_sns_topic.alarms.arn]
}

# O alarme que realmente importa: nao ha nenhuma task de pe. Antes disso, a
# unica forma de descobrir que o servidor morreu era o jogo parar de funcionar.
resource "aws_cloudwatch_metric_alarm" "no_running_tasks" {
  alarm_name          = "${var.project_name}-sem-task-rodando"
  alarm_description   = "O service esta sem nenhuma task saudavel - o jogo esta fora do ar."
  namespace           = "ECS/ContainerInsights"
  metric_name         = "RunningTaskCount"
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"

  dimensions = {
    ClusterName = aws_ecs_cluster.main.name
    ServiceName = aws_ecs_service.server.name
  }

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "unhealthy_targets" {
  alarm_name          = "${var.project_name}-alvo-nao-saudavel"
  alarm_description   = "O ALB esta reprovando o healthcheck da task."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    LoadBalancer = aws_lb.server.arn_suffix
    TargetGroup  = aws_lb_target_group.server.arn_suffix
  }

  alarm_actions = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "high_cpu" {
  alarm_name          = "${var.project_name}-cpu-alta"
  alarm_description   = "CPU sustentada acima de 80 por cento: o deep clone do estado por turno e o primeiro gargalo esperado."
  namespace           = "AWS/ECS"
  metric_name         = "CPUUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    ClusterName = aws_ecs_cluster.main.name
    ServiceName = aws_ecs_service.server.name
  }

  alarm_actions = local.alarm_actions
}

# Partida encerrada por excecao do engine. Uma ou outra e ruido; uma rajada
# significa bug novo em producao.
resource "aws_cloudwatch_metric_alarm" "match_aborts" {
  alarm_name          = "${var.project_name}-partidas-abortadas"
  alarm_description   = "Varias partidas encerradas por erro do servidor em poucos minutos."
  namespace           = local.app_namespace
  metric_name         = "MatchAborted"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
}

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = var.project_name

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "Jogo: partidas e jogadores"
          region = var.aws_region
          view   = "timeSeries"
          period = 60
          metrics = [
            [local.app_namespace, "ActiveMatches", { stat = "Maximum", label = "Partidas ativas" }],
            [local.app_namespace, "ConnectedPlayers", { stat = "Maximum", label = "Jogadores conectados" }],
            [local.app_namespace, "QueuedPlayers", { stat = "Maximum", label = "Na fila" }],
          ]
        }
      },
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "Latencia de resolucao de turno (ms)"
          region = var.aws_region
          view   = "timeSeries"
          period = 60
          metrics = [
            [local.app_namespace, "TurnResolveMs", { stat = "p50", label = "p50" }],
            [local.app_namespace, "TurnResolveMs", { stat = "p95", label = "p95" }],
            [local.app_namespace, "TurnResolveMs", { stat = "p99", label = "p99" }],
          ]
        }
      },
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "Recursos da task"
          region = var.aws_region
          view   = "timeSeries"
          period = 60
          metrics = [
            ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.server.name, { stat = "Average", label = "CPU %" }],
            ["AWS/ECS", "MemoryUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.server.name, { stat = "Average", label = "Memoria %" }],
          ]
        }
      },
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "Borda: requisicoes e erros"
          region = var.aws_region
          view   = "timeSeries"
          period = 60
          metrics = [
            ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", aws_lb.server.arn_suffix, { stat = "Sum", label = "Requisicoes" }],
            ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", aws_lb.server.arn_suffix, { stat = "Sum", label = "5xx da aplicacao" }],
            ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.server.arn_suffix, { stat = "p95", label = "p95 (s)" }],
          ]
        }
      },
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "Rejeicoes por limite (abuso ou saturacao)"
          region = var.aws_region
          view   = "timeSeries"
          period = 60
          metrics = [
            [local.app_namespace, "RateLimited", { stat = "Sum", label = "Eventos barrados" }],
            [local.app_namespace, "ConnectionRejected", { stat = "Sum", label = "Conexoes recusadas" }],
            [local.app_namespace, "MatchAborted", { stat = "Sum", label = "Partidas abortadas" }],
          ]
        }
      },
    ]
  })
}
