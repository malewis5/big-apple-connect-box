module github.com/malewis5/big-apple-connect-box/apps/fleet-agent

go 1.27.4

require (
	github.com/malewis5/big-apple-connect-box/packages/fleet-protocol v0.0.0
	golang.org/x/sys v0.33.0
)

require github.com/go-jose/go-jose/v4 v4.1.9 // indirect

replace github.com/malewis5/big-apple-connect-box/packages/fleet-protocol => ../../packages/fleet-protocol
