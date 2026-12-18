# MAT web installer

Deploy the [Migrations Acceleration Toolkit (MAT)](https://awslabs.github.io/migrations-acceleration-toolkit/) into your AWS account from a page in your browser. No CloudShell, no console clicking and no `deploy.sh` prompts.

The installer runs on your own computer and uses the AWS sign-in you already have: IAM Identity Center (SSO) profiles, other `~/.aws` profiles, or environment variables. Your credentials stay on your machine. The page only talks to the installer, and the installer only talks to AWS.

## What you need

- Node.js 20 or newer
- An AWS profile with administrator rights in the target account, like the quick start assumes
- If you use SSO, sign in first: `aws sso login --profile <name>`

You don't need Docker, the AWS CDK, an ARM machine or 64 GB of RAM. The build runs in AWS.

## Run it

```bash
git clone https://github.com/awslabs/migrations-acceleration-toolkit.git
cd migrations-acceleration-toolkit/installer
npm ci
npm start
```

Your browser opens at a `http://127.0.0.1:<port>/#t=<token>` address. If it doesn't open, copy the link from the terminal. Keep the terminal open while MAT installs.

Options: `npm start -- --port 8080` picks a port, and `npm start -- --no-open` stops the browser from opening.

## What happens

The page is a wizard: one screen per step, with **Back** and **Next** at the bottom. **Next** only unlocks once a step is complete.

1. **Welcome.** What gets installed, how long it takes and what you need.
2. **Connect.** Pick a profile and Region. The installer shows which account and role you're signed in as.
3. **Your setup.** These are the same questions `deploy.sh` asks, with the quick start defaults. For a first install you only need your email. The AI model is a drop-down of the Amazon Bedrock text models offered in your Region, with Claude Sonnet preselected. If the list can't be loaded, you can type a model or inference profile id instead.
4. **Checks.** These run by themselves. Before changing anything, the installer looks at your credentials, VPC and Elastic IP quotas, Graviton (t4g) capacity, Bedrock model access, CDK bootstrap and any earlier install. Red items block the install, and a leftover install can be removed right there. Yellow items are warnings.
5. **Review.** A summary of your choices, with links to change them, then **Install MAT**.
6. **Installing.** MAT is built on a temporary build server in your account, so your computer doesn't need Docker or lots of memory. Every install step is listed with its status and time taken, and you can open any step to read its live log. Choose **Save full log** to keep a copy. This takes about 40 minutes.
7. **Done.** **Open MAT**, the sign-in steps, and **Remove the build server** to tidy up. MAT keeps running.

**If AWS has no capacity for an instance type.** This can happen to the temporary build server or to MAT's own server. The install pauses, and the page shows the closest instance types that are available in your Region, none of them smaller. Pick one and the install carries on with it, or cancel. For MAT's server, the build is not repeated: only the deploy runs again. The check step also confirms up front that your chosen MAT server type is offered in the Region.

If you close the page, run `npm start` again and connect. The installer finds the install in progress and picks up where it left off.

## Security notes

- The server listens on `127.0.0.1` only. Every API call must carry the one-time token from the start-up link, and requests for any other host name are refused, so other websites in your browser can't use it.
- The temporary build server has administrator rights, because preparing the account, creating MAT's IAM roles and importing its certificate all need them. Remove it once MAT is up.
- Settings are checked twice before anything reaches AWS: in the installer, and again by the template's own allowed patterns.

## If something goes wrong

- **"Your AWS sign-in has expired."** Run `aws sso login --profile <name>` and choose Connect again.
- **The install stops.** The step that failed turns red and opens its log, so you can see the exact error. The log is also kept for 14 days in CloudWatch Logs, in the `/mat-installer/builder` log group. To look at it yourself, tick **Keep the build server if the install fails** before you install. Then connect to it with Session Manager and read `/var/log/mat-install.log`.
- **"Existing install" is red.** An earlier install is still running, or it left its build server behind. The check shows buttons right under it. Choose **Follow the earlier install** to watch it, or **Remove leftover install** to clean it up. Removing takes 3 to 5 minutes, and then the checks run again by themselves. MAT itself is never removed.

## Files

| Path | What it is |
| --- | --- |
| `bin/mat-web-installer.js` | Starts the local server and opens your browser |
| `src/server.js` | Local web server (127.0.0.1, token check) |
| `src/aws.js` | Every AWS call: profiles, account checks, launch, progress, clean-up |
| `public/index.html` | The installer page |
| `template/mat-installer.yaml` | Definition of the temporary build server (used by the installer; you never handle it) |
| `test/` | Tests (`npm test`), run against a mocked AWS |

Licensed under Apache-2.0, the same licence as MAT.
