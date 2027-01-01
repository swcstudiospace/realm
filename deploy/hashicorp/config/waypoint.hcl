# Optional Waypoint reference configuration (Phase 125, FAB-18).
# Waypoint is pinned at 0.11.4, private-only and never the only way in: Realm reachability,
# the live proof and operator SSH never depend on Waypoint.
project = "realm"

# Start any Waypoint server on the private management host with loopback listeners only, for
# example: waypoint server run -listen-grpc=127.0.0.1:9702 -listen-http=127.0.0.1:9701
# Never bind a Waypoint listener to a public or wildcard address.
