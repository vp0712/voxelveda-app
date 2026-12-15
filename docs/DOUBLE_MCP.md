# Voxel Veda quote enquiries with The Double

Two separate connections are involved. Neither requires a Voxel Veda staff login to be shared.

1. **ChatGPT to The Double** lets the owner manage their agent. In [The Double settings](https://help.thedouble.ai/mcp/settings), open Settings → MCP. When available, copy the remote URL from that account. In [ChatGPT Plugins on the web](https://chatgpt.com/plugins), choose + → Add custom MCP server. Use the copied URL and OAuth. Check the workspace and requested access before authorising. Install the plugin, inspect the discovered tools and start with a read-only check. If the option is absent, verify [workspace eligibility and permissions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).
2. **The Double to the Hub** gives the selected agent a public service list and an editable quote link. The new Hub route accepts stateless Streamable HTTP requests. It cannot submit an RFQ, access a customer record, retrieve an invoice, reserve a time or send a message. The server's only inputs for a quote link are a fixed service code and optional whole quantity. Keep confidential job details out of chat and links.

## Install and check in an isolated checkout

Run the normal repository setup with Node 22.13+ and the test environment. No new runtime dependency or database migration is needed.

```sh
node scripts/double-mcp-test.js
npm run check
npm test
npm run build
```

The focused test uses loopback, temporary credentials and an in-memory limiter. The existing customer form retains the privacy checkbox and its normal submission protections. A URL fragment carries only the service and optional quantity. People with the link can see those values. An unrecognised fragment leaves the form unchanged.

## Configure the provider after an approved deployment

- Keep the endpoint disabled until the application and permissions have been checked. Configure the target service with `VV_DOUBLE_MCP_ENABLED=true` and exactly one credential source. Separate production and staging. Keep credential values out of Git, logs, links and chat.
- For Hub-managed setup, set `VV_DOUBLE_MCP_SIGNING_KEY` to 32 cryptographically random bytes encoded as 64 lowercase hexadecimal characters. Use the deployment secret store. The server derives a separate read-only credential scoped to this application origin. The signing key never goes to the browser or provider.
- In the Hub, an admin or super admin with permanent user and role management rights opens Settings → The Double → Check status. Copy the server URL. Copy token requires permanent API token management permission and the Hub’s additional security verification. Each credential access is audited. Paste the credential only into the approved provider’s Bearer token field and clear the clipboard afterwards. The last successful tool call is specific to this server instance since startup. It does not prove channel delivery.
- Alternatively, for an externally managed bearer token, omit the signing key and set `VV_DOUBLE_MCP_TOKEN_SHA256` to the lowercase hex SHA-256 digest of a dedicated, high-entropy 64-character hex token. Store the raw value in the provider. Hub token copy is disabled in this mode.
- In [The Double tools](https://help.thedouble.ai/actions/tools/tools-overview), choose Library → Tools → MCP servers. Use the approved HTTPS host and path `/api/integrations/double/mcp`. The intended production address after rollout is `https://app.voxelveda.com/api/integrations/double/mcp`. Choose Bearer token and enter only the token value. Limit availability to the Voxel Veda enquiry agent. Keep approvals on during testing. The machine client must send application/json without cookies, browser Origin headers or URL parameters.
- Confirm that exactly `voxel_services` and `voxel_quote_link` appear. Run the first with no arguments. Run the second with `{"service":"printing","quantity":5}`. Open the returned URL and check the editable project and quantity, empty contact fields and unchecked consent. Do not submit a production test. If the provider cannot discover these tools or the app has not been released, use the normal [quote form](https://app.voxelveda.com/request-quote) without a fragment and keep the integration paused.
- For [WhatsApp Business](https://help.thedouble.ai/channels/whatsapp/connecting-whatsapp-business), check account availability and owner permissions first. Do not migrate an existing CRM number. Verify phone coexistence with Meta before registering a number. Cloud-only registration can disable the phone app. Keep real replies, Instagram, bookings, paid usage and voice calls disabled during verification.
- To stop tool access, disable the endpoint and remove the provider connection. If rotating, replace the signing key or stored digest and update the provider token and verify that the old token is rejected. Pause replies separately in the provider. Disabling the Hub tool does not stop the agent from responding through already active channels.
