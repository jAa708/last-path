# A small invented stack to try "draft my service map" with a coding agent.
# It is an example to read, not to apply: no account, no secrets, no backend.

variable "ami" {
  type = string
}

variable "subnets" {
  type        = list(string)
  description = "One private subnet in each of three availability zones"
}

variable "private_key_path" {
  type = string
}

# ---------------------------------------------------------------- web tier
resource "aws_instance" "web" {
  count         = 3
  ami           = var.ami
  instance_type = "m6i.large"
  subnet_id     = var.subnets[count.index]

  tags = {
    Name    = "tix-web-${count.index + 1}"
    Service = "Ticket shop"
    # Load test of October: one server cannot carry a sale day, two can.
    MinHealthy = "2"
  }
}

resource "aws_lb" "shop" {
  name               = "tix-lb"
  load_balancer_type = "application"
  subnets            = var.subnets
}

resource "aws_lb_target_group_attachment" "web" {
  count            = length(aws_instance.web)
  target_group_arn = aws_lb_target_group.web.arn
  target_id        = aws_instance.web[count.index].id
}

resource "aws_lb_target_group" "web" {
  name     = "tix-web"
  port     = 8080
  protocol = "HTTP"
  vpc_id   = data.aws_subnet.first.vpc_id
}

data "aws_subnet" "first" {
  id = var.subnets[0]
}

# ---------------------------------------------------------------- database
# PostgreSQL on two machines. Patroni promotes the standby when the primary stops.
resource "aws_instance" "db" {
  for_each      = { a = 0, b = 1 }
  ami           = var.ami
  instance_type = "r6i.xlarge"
  subnet_id     = var.subnets[each.value]

  tags = {
    Name    = "tix-db-${each.key}"
    Service = "Ticket shop, Refunds"
    Role    = "patroni"
  }
}

# ---------------------------------------------------------------- refunds
# One worker. It reads the payment queue and writes to the same database.
resource "aws_instance" "refund_worker" {
  ami           = var.ami
  instance_type = "t3.medium"
  subnet_id     = var.subnets[2]

  tags = {
    Name    = "tix-refund-1"
    Service = "Refunds"
  }
}

# ---------------------------------------------------------------- entry scanners at the venue
# The scanners reach the web tier through either tunnel.
resource "aws_vpn_connection" "venue" {
  for_each            = toset(["north", "south"])
  customer_gateway_id = aws_customer_gateway.venue[each.key].id
  type                = "ipsec.1"
  static_routes_only  = true
  transit_gateway_id  = aws_ec2_transit_gateway.core.id

  tags = {
    Name    = "tix-vpn-${each.key}"
    Service = "Entry scanning"
  }
}

resource "aws_customer_gateway" "venue" {
  for_each   = { north = "203.0.113.10", south = "203.0.113.20" }
  bgp_asn    = 65000
  ip_address = each.value
  type       = "ipsec.1"
}

resource "aws_ec2_transit_gateway" "core" {
  description = "tix-core"
}
