# n8n-nodes-mailvender

[Mailvender](https://www.mailvender.com) for [n8n](https://n8n.io): keep your contacts in step with your other apps, and start workflows when something happens in Mailvender.

## Install

In n8n: **Settings → Community nodes → Install**, enter `n8n-nodes-mailvender`, tick the box and press Install. (Self-hosted n8n only, until n8n verifies the node for n8n Cloud.)

## Credentials

1. In Mailvender, open **Settings → Developers → API keys** and create a key (only workspace owners can). It starts with `mv_` and is shown once.
2. In n8n, add a **Mailvender API** credential and paste the key. Leave **API Address** as it is.

n8n checks the key at once and shows the workspace's name if it works.

## Mailvender node (actions)

| Resource | Operation | What it does |
| --- | --- | --- |
| Contact | Create or Update | Adds someone, or updates them if their address is already a contact: fields (first name, last name, your own), tags to add, tags to remove. An existing contact keeps their status: an unsubscribed person stays unsubscribed. They are added as confirmed, so only add people who agreed to get your email. |
| Contact | Get | Finds a contact by address. Returns nothing (not an error) when the address isn't a contact. |
| Contact | Get Many | Lists contacts, newest first. Filters: status, tag, part of an address. |
| Contact | Remove Tags | Takes tags off a contact. |
| Signup Form | Sign Up | Signs someone up through one of your forms. Mailvender emails them a link, and they become a contact only once they confirm. |
| Suppression | Create | Stops emailing an address, for example when they opt out in another app. |
| Suppression | Get Many | Your do-not-send list: unsubscribes, bounces, spam reports and blocks. |
| Automation | Add Contact | Starts an automation that begins with "Is added to it" for a contact. |
| Email | Send | Sends one email (HTML) from one of your senders, to up to 50 addresses (each gets their own copy). |

The node can be used as a tool by n8n's AI Agent.

## Mailvender Trigger

Starts a workflow when one of these happens: contact added, contact tagged (optionally one tag), unsubscribed, campaign sent, campaign results (a day later), campaign paused, and for each email: sent, delivered, opened, link clicked, bounced, marked as spam, failed.

Activating the workflow adds a webhook in your Mailvender workspace (you'll see it in Settings → Developers → Webhooks, named after the workflow); deactivating it removes the webhook. Every request is checked against Mailvender's signature, so nobody else can start your workflow.

Mailvender sends only to public internet addresses. On self-hosted n8n, set `WEBHOOK_URL` to an address the internet can reach.

**Simplify** (on by default) gives the event's data with `event_type` and `event_id`; switch it off for the whole signed event.

## Docs

- Integrations guide: https://www.mailvender.com/docs/integrations
- API: https://www.mailvender.com/docs/api
- Webhook events: https://www.mailvender.com/docs/webhooks

## Develop

```bash
npm install
npm test        # builds, then runs the tests in test/
npm run lint    # n8n's own checks for community nodes
npm run dev     # starts n8n at http://localhost:5678 with this node loaded
```

### Publishing

n8n only verifies nodes that GitHub Actions published to npm with provenance (proof of which code a package was built from), so a plain `npm publish` is refused. `.github/workflows/publish.yml` publishes every version tag. Once:

1. Push this folder to a **public** GitHub repository named `n8n-nodes-mailvender` (the address in `package.json`; npm refuses provenance when they differ or the repository is private).
2. Switch on two-factor authentication on npmjs.com, then make a short-lived granular access token that can publish, and add it in GitHub as the repository secret `NPM_TOKEN` (Settings → Secrets and variables → Actions). It's for the first version only: npm is ending tokens like it in early 2027.

First version: `git tag 0.1.0 && git push origin 0.1.0`. Later ones: `npm run release`, which asks for the version, updates the changelog and pushes the tag. When it's on npm, submit it in [n8n's Creator Portal](https://creators.n8n.io/nodes). Once the package exists, set npm's Trusted Publisher (workflow `publish.yml`) and delete the token and the secret.
