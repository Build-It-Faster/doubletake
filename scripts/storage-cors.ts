import { GetBucketCorsCommand, PutBucketCorsCommand, type CORSRule } from '@aws-sdk/client-s3';
import { storage } from '../src/server/storage';
import { config } from '../src/server/config';
const { client, bucket } = await storage();
let rules: CORSRule[] = [];
try { rules = (await client.send(new GetBucketCorsCommand({ Bucket: bucket }))).CORSRules || []; }
catch (error: any) {
  if (!['NoSuchCORSConfiguration', 'NoSuchCORSConfigurationException', 'NoSuchCorsConfiguration'].includes(error.name) && error.$metadata?.httpStatusCode !== 404) {
    console.error('Could not read bucket CORS. This key needs readBuckets/writeBuckets, or configure the rule manually using deploy/bucket-cors.json. Existing CORS was left unchanged.');
    process.exit(1);
  }
}
const ruleId = `doubletake-${new Bun.CryptoHasher('sha256').update(config.origin).digest('hex').slice(0, 12)}`;
const rule: CORSRule = { ID: ruleId, AllowedOrigins: [config.origin], AllowedMethods: ['PUT', 'GET', 'HEAD'], AllowedHeaders: ['content-type', 'x-amz-meta-sha256', 'x-amz-*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600 };
try {
await client.send(new PutBucketCorsCommand({ Bucket: bucket, CORSConfiguration: { CORSRules: [...rules.filter(r => r.ID !== ruleId), rule] } }));
console.log(`Bucket CORS configured for ${config.origin}. Unrelated existing rules preserved.`);

} catch { console.error('CORS update denied. Configure deploy/bucket-cors.json with a bucket administrator, or keep the automatic upload relay fallback. Existing CORS rules were preserved.'); process.exitCode = 1; }
