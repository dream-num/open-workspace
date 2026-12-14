# 0108. Select the outbound route per model connection

A deployment may reach a public model relay through a corporate proxy while keeping private inference on the internal network. Changing the global HTTP dispatcher would affect every module. Accepting arbitrary proxy URLs from an administrative request would also turn the server into a relay to destinations chosen by that request.

The operator supplies named proxies in server configuration. Deployment administrators choose one by name on an individual connection. The Models module shares a bounded set of dispatchers by route, including a separate direct dispatcher. The SDK receives the chosen transport for HTTPS and WebSocket calls. Unknown routes fail closed. DNS-pinned dataset uploads refuse explicit proxies. The server default remains available for deployments that already manage egress outside the application.

On macOS, selecting the host's local proxy is opt-in. The API and worker consult the operating system for a static loopback HTTPS proxy using the built-in scutil with a fixed argument and empty environment. They never execute proxy scripts or accept network-supplied proxy hosts. This selects a local CONNECT listener for this provider, independent of the browser and OS bypass lists. Other proxy destinations still need operator configuration.

This keeps credentials out of model catalog rows, administrative responses and change events. Operators must distribute the same route configuration to workers and API servers. An administrator changing a connection affects new dispatches. Stop active sessions separately when immediate revocation is necessary.
