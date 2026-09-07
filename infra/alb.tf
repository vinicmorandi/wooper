resource "aws_lb" "server" {
  name               = "${var.project_name}-alb"
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = data.aws_subnets.default.ids

  # Socket.IO faz ping a cada 25s; 60s (o default) corta conexao ociosa em
  # cima da hora. 300s deixa folga sem segurar socket morto para sempre.
  idle_timeout = 300

  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "server" {
  name        = "${var.project_name}-tg"
  port        = var.container_port
  protocol    = "HTTP"
  vpc_id      = data.aws_vpc.default.id
  target_type = "ip" # awsvpc: cada task tem ENI propria

  # 5s de espera na drenagem: partida em memoria nao sobrevive ao deploy de
  # qualquer jeito, e o servidor ja avisou os clientes no SIGTERM.
  deregistration_delay = 5

  health_check {
    path                = "/healthz"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  # Necessario no dia em que desired_count > 1: sem afinidade, o handshake do
  # Socket.IO em polling pode cair em tasks diferentes e nunca completar.
  # Com uma task so e inofensivo, entao ja fica ligado.
  stickiness {
    type            = "lb_cookie"
    cookie_duration = 3600
    enabled         = true
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.server.arn
  port              = 80
  protocol          = "HTTP" # o TLS termina no CloudFront, a frente

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.server.arn
  }
}
