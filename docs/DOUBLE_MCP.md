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

- The route stays off unless both settings are present. Use separate staging and production credentials. Generate 32 random bytes as 64 lowercase hex characters in a password manager. Use this value only in the provider's Bearer token field. Never use a staff session, WhatsApp token, or another system's credentials.
- Set `VV_DOUBLE_MCP_TOKEN_SHA256` to the lowercase hexadecimal SHA-256 digest of the exact token text without a newline. For a local Bash session with history-safe entry, use the following. Only the digest prints. Keep the original value in your secure store.

```bash
read -r -s -p 'Dedicated Double token: ' VV_TOKEN
printf '\n'
printf '%s' "$VV_TOKEN" | openssl dgst -sha256 -r | cut -d ' ' -f 1
unset VV_TOKEN
```

- Set `VV_DOUBLE_MCP_ENABLED=true` in the target service environment only when ready to test. Use the approved release workflow. No environment value belongs in Git, a URL or a conversation.
- In [The Double tools](https://help.thedouble.ai/actions/tools/tools-overview), choose Library → Tools → MCP servers. Use the approved HTTPS host and path `/api/integrations/double/mcp`. The intended production address after rollout is `https://app.voxelveda.com/api/integrations/double/mcp`. Choose Bearer token and enter only the token value. Limit availability to the Voxel Veda enquiry agent. Keep approvals on during testing. The machine client must send application/json without cookies, browser Origin headers or URL parameters.
- Confirm that exactly `voxel_services` and `voxel_quote_link` appear. Run the first with no arguments. Run the second with `{"service":"printing","quantity":5}`. Open the returned URL and check the editable project and quantity, empty contact fields and unchecked consent. Do not submit a production test. If the provider cannot discover these tools or the app has not been released, use the normal [quote form](https://app.voxelveda.com/request-quote) without a fragment and keep the integration paused.
- For [WhatsApp Business](https://help.thedouble.ai/channels/whatsapp/connecting-whatsapp-business), check account availability and owner permissions first. Do not migrate an existing CRM number. Verify phone coexistence with Meta before registering a number. Cloud-only registration can disable the phone app. Keep real replies, Instagram, bookings, paid usage and voice calls disabled during verification.
- To stop tool access, disable the endpoint and remove the provider connection. If rotating, replace the stored digest and the provider token together and verify that the old token is rejected. Pause replies separately in the provider. Disabling the Hub tool does not stop the agent from responding through already active channels.
