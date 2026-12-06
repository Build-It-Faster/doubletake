# Set up a bucket for shared recording

Solo recording works directly in [Doubletake](https://build-it-faster.github.io/doubletake/). This guide is for hosts who want to invite guests and keep the originals in their own private Cloudflare R2 bucket. Guests only need the invite link.

## Use an existing bucket

1. In R2, select a private bucket. Create an R2 API token with **Object Read & Write**, scoped to that bucket. Save the **Access Key ID** and **Secret Access Key** shown on the confirmation page. [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/)
2. In the bucket’s **Settings → CORS Policy**, apply the policy below. Replace the example origin with the origin shown under **Need to set up your bucket?** in Doubletake. An origin includes the scheme and host, plus a port if present.
3. In Doubletake, choose **Enter keys manually**. Enter your Cloudflare account ID, bucket name, Access Key ID, and Secret Access Key. Keep the default studio folder unless you want a separate workspace. Leave the session token blank for a host who needs to invite guests.
4. Select **Connect R2 bucket**, create a session, then **Copy guest invite**. Enter the studio when you’re ready to record.

Paste this into the Cloudflare dashboard’s CORS editor. If the bucket has existing rules, add this rule to the list.

~~~json
[
  {
    "AllowedOrigins": ["https://recorder.example.com"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "x-amz-meta-sha256"],
    "MaxAgeSeconds": 600
  }
]
~~~

The browser uses the bucket-scoped S3 keys. Keep your account API token in your terminal or secret manager. [R2 CORS settings](https://developers.cloudflare.com/r2/buckets/cors/)

## Create a bucket with OpenTofu

The starter creates a private bucket, applies its CORS policy, and generates a bucket-scoped key in your account. [Install OpenTofu](https://opentofu.org/docs/intro/install/) and enable R2 in your Cloudflare account. The hosted demo serves the client.

1. Clone this repository. In Cloudflare, create a bootstrap API token restricted to your account with **Workers R2 Storage → Edit** and **Account API Tokens → Edit**. Set it privately in your shell as `CLOUDFLARE_API_TOKEN`.
2. From the repository root, set your account ID and the recorder’s origin. For the hosted demo, use the origin displayed under **Need to set up your bucket?**. For a locally served client, use `http://localhost:3000`.

~~~sh
export TF_VAR_account_id='YOUR_32_CHARACTER_CLOUDFLARE_ACCOUNT_ID'
export TF_VAR_app_origin='https://recorder.example.com'
# Optional when you want a different bucket name:
# export TF_VAR_bucket_name='my-recordings'

tofu -chdir=infra/bring-your-own init
tofu -chdir=infra/bring-your-own plan -out=local.tfplan
~~~

3. Review the plan. It should create a bucket, a CORS policy, and a bucket-scoped token. Apply it and save the connection file.

~~~sh
tofu -chdir=infra/bring-your-own apply local.tfplan
(umask 077; tofu -chdir=infra/bring-your-own output -json browser_connection > connection.private.json)
~~~

4. In Doubletake, choose **Load your OpenTofu connection JSON** and open the file. You can also paste its contents into **Paste connection JSON**. The browser keeps the connection in memory, so reconnect after reloading.

If you prefer a variables file, copy `example.tfvars` to `local.tfvars` in this directory, fill it in, and add `-var-file=local.tfvars` to the plan command. Use the same working directory for future plans so OpenTofu can find the existing state.

## Optional TURN relay

Try a call first. TURN can help when a restrictive network blocks a direct peer-to-peer call. Recording and uploading can continue if a call drops.

1. Enable a workers.dev subdomain in your Cloudflare account. Add **Calls → Edit** and **Workers Scripts → Edit** to the bootstrap token permissions.
2. In the same OpenTofu workspace and with the same bucket inputs, build the issuer and enable TURN. Use Bun for this step.

~~~sh
bun install --frozen-lockfile
bun run build:turn
export REST_API_BEARER="$CLOUDFLARE_API_TOKEN"
export TF_VAR_enable_turn=true
export TF_VAR_workers_subdomain='YOUR_ACCOUNT_SUBDOMAIN'
tofu -chdir=infra/bring-your-own plan -out=local.tfplan
~~~

3. Review and apply the plan. Export a fresh `connection.private.json` using the command above and reload the connection in Doubletake. Keep the TURN variables in subsequent plans if you want to retain the relay.

The issuer Worker vends six-hour TURN credentials. Its issuer token stays private, and only short-lived relay credentials are shared with invited guests. If you use your own compatible issuer, enter its HTTPS URL and access token under **Optional TURN relay** in the manual connection form. [Cloudflare TURN credentials](https://developers.cloudflare.com/realtime/turn/generate-credentials/)

## Troubleshooting and cleanup

- **R2 cannot be reached or ETag is missing:** Check that the CORS origin matches the page you’re using, including its scheme and port. Verify that the policy exposes `ETag` and `x-amz-meta-sha256`.
- **Access denied:** Check the account ID, bucket, and bucket-scoped S3 key. A host who needs to invite guests must connect with a parent key. [Temporary R2 credentials](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/)
- **Guest invite expired:** The host can make a fresh invite. Guests can still play and download saved local files from **On this device**.
- **Costs and secrets:** R2 storage and operations are billed by your provider. TURN adds Worker and relay usage when enabled. Keep OpenTofu state, plans, and `connection.private.json` private. They can contain credentials. The bucket has destruction protection. Revoke the parent R2 token to stop access from its derived guest credentials.
