# CloudFront existe aqui por um motivo unico e concreto: TLS de graca em um
# dominio *.cloudfront.net. O front esta em HTTPS no Vercel, entao o browser
# recusa abrir WebSocket em ws:// - precisa ser wss://. Um ALB so faz HTTPS com
# certificado ACM, que exige dominio proprio; o CloudFront resolve sem dominio.
data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_origin_request_policy" "all_viewer" {
  name = "Managed-AllViewer"
}

resource "aws_cloudfront_distribution" "server" {
  enabled         = true
  comment         = "${var.project_name} - borda TLS do servidor de batalhas"
  http_version    = "http2"
  price_class     = "PriceClass_100" # so America do Norte + Europa: e um demo
  is_ipv6_enabled = true

  origin {
    domain_name = aws_lb.server.dns_name
    origin_id   = "alb"

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "http-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id       = "alb"
    viewer_protocol_policy = "redirect-to-https"

    # WebSocket exige o metodo completo e nada de cache: a resposta e um
    # upgrade de conexao, nao um corpo cacheavel.
    allowed_methods = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods  = ["GET", "HEAD"]

    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer.id

    compress = true
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
