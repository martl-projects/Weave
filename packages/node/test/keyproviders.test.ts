import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AwsKmsProvider, AzureKeyVaultProvider, envCredentials, GcpKmsProvider, LocalProvider, signV4, VaultTransitProvider } from '../src/keyproviders.ts';
import { resolveHome } from '../src/index.ts';
import { AwsStub, AzureStub, GcpStub, OidcStub, VaultStub } from './helpers/stubs.ts';

const dirs: string[] = [];
let oidc: OidcStub;
let vault: VaultStub;
beforeAll(async () => {
  oidc = await new OidcStub().start();
  vault = await new VaultStub(oidc).start();
});
afterAll(async () => {
  await vault.stop();
  await oidc.stop();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const key = new Uint8Array(32).fill(9);
const ctx = { space: 'project:abc', epoch: 2 };

describe('key providers', () => {
  it('local: wraps with the home vault, bound to space and epoch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weave-kp-'));
    dirs.push(dir);
    const local = new LocalProvider(resolveHome(dir));
    const wrapped = await local.wrap(key, ctx);
    expect(await local.unwrap(wrapped, ctx)).toEqual(key);
    await expect(local.unwrap(wrapped, { ...ctx, epoch: 3 })).rejects.toThrow();
  });

  it('vault: Transit with a derivation context, the server’s token, and destroying the key', async () => {
    vault.createKey('weave');
    const spec = { kind: 'vault' as const, address: vault.address, key: 'weave', jwt: { role: 'employees' } };
    const byToken = new VaultTransitProvider(spec, { token: vault.rootToken });
    const wrapped = await byToken.wrap(key, ctx);
    expect(wrapped).toMatch(/^vault:v1:/);
    expect(await byToken.unwrap(wrapped, ctx)).toEqual(key);
    await expect(byToken.unwrap(wrapped, { ...ctx, space: 'project:other' })).rejects.toThrow(/Vault failed/);

    await expect(new VaultTransitProvider(spec, {}).unwrap(wrapped, ctx)).rejects.toThrow(/no way to sign in/);
    await expect(new VaultTransitProvider(spec, { token: 'expired' }).unwrap(wrapped, ctx)).rejects.toThrow(/refused/);

    // Shredding: the key is gone, and with it every wrapped part.
    await byToken.destroy();
    expect(vault.hasKey('weave')).toBe(false);
    await expect(byToken.unwrap(wrapped, ctx)).rejects.toThrow();
  });

  it('azure: Key Vault RSA wrap bound to space and epoch, the server’s sign-in with its app’s secret, and deleting the key', async () => {
    const azure = await new AzureStub(oidc).start();
    try {
      azure.createKey('weave');
      const spec = { kind: 'azure' as const, vault: azure.url, key: 'weave', tenant: 'acme', clientId: 'weave-app', authority: azure.url };
      const service = new AzureKeyVaultProvider(spec, { azureClientSecret: azure.secret });
      const wrapped = await service.wrap(key, ctx);
      expect(await service.unwrap(wrapped, ctx)).toEqual(key);
      await expect(service.unwrap(wrapped, { ...ctx, epoch: 3 })).rejects.toThrow(/another space or epoch/);
      await expect(new AzureKeyVaultProvider(spec, {}).unwrap(wrapped, ctx)).rejects.toThrow(/no way to sign in/);
      // Deleting the key: nothing opens any more.
      await service.destroy();
      expect(azure.hasKey('weave')).toBe(false);
      await expect(service.unwrap(wrapped, ctx)).rejects.toThrow();
    } finally {
      await azure.stop();
    }
  });

  it('signs AWS requests as AWS’s own test suite does (Signature Version 4)', () => {
    const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
    const at = new Date('2015-08-30T12:36:00Z');
    // get-vanilla
    expect(signV4({ method: 'GET', url: 'https://example.amazonaws.com/' }, credentials, 'us-east-1', 'service', at).authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
    // The IAM example from AWS's documentation: a query and a content type.
    expect(
      signV4({ method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' } }, credentials, 'us-east-1', 'iam', at).authorization,
    ).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
  });

  it('aws: KMS with the space and epoch as encryption context, the server’s keys, and deleting the key', async () => {
    const aws = await new AwsStub(oidc).start();
    try {
      const alias = aws.createKey('weave');
      const role = aws.createRole('weave-employees');
      const spec = { kind: 'aws' as const, region: aws.region, key: alias, role, endpoint: aws.url, sts: aws.url };
      const server = new AwsKmsProvider(spec, { aws: aws.createUser('weave-server') });
      const wrapped = await server.wrap(key, ctx);
      expect(wrapped).toMatch(/^aws:/);
      expect(await server.unwrap(wrapped, ctx)).toEqual(key);
      // Bound to its space and epoch.
      await expect(server.unwrap(wrapped, { ...ctx, epoch: 3 })).rejects.toThrow(/refused: InvalidCiphertextException/);
      // A wrong secret doesn't sign.
      await expect(new AwsKmsProvider(spec, { aws: { accessKeyId: aws.createUser('x').accessKeyId, secretAccessKey: 'wrong' } }).wrap(key, ctx)).rejects.toThrow(/InvalidSignatureException/);

      expect(aws.log.find((l) => l.op === 'Encrypt')?.context).toBe('weave/kms/v1:project:abc:2');
      await expect(new AwsKmsProvider(spec, {}).unwrap(wrapped, ctx)).rejects.toThrow(/no way to sign in/);

      // Shredding schedules the key's deletion: nothing opens from then on.
      await server.destroy();
      expect(aws.keyState(alias)).toBe('PendingDeletion');
      await expect(server.unwrap(wrapped, ctx)).rejects.toThrow(/KMSInvalidStateException/);
    } finally {
      await aws.stop();
    }
  });

  it('gcp: Cloud KMS with the space and epoch as authenticated data, a service account, and destroying every version', async () => {
    const gcp = await new GcpStub(oidc).start();
    try {
      const path = gcp.createKey('weave');
      const spec = { kind: 'gcp' as const, key: path, workload: gcp.workload, endpoint: gcp.url, sts: `${gcp.url}/v1/token` };
      const account = gcp.createServiceAccount('weave-server');
      const server = new GcpKmsProvider(spec, { gcpServiceAccount: account });
      const wrapped = await server.wrap(key, ctx);
      expect(wrapped).toMatch(/^gcp:/);
      expect(await server.unwrap(wrapped, ctx)).toEqual(key);
      await expect(server.unwrap(wrapped, { ...ctx, space: 'project:other' })).rejects.toThrow(/refused: INVALID_ARGUMENT/);
      // The key file from the environment, as JSON or as a file.
      expect(envCredentials({ WEAVE_GCP_SERVICE_ACCOUNT: JSON.stringify(account) }).gcpServiceAccount?.client_email).toBe(account.client_email);
      // Another key signs nothing.
      await expect(new GcpKmsProvider(spec, { gcpServiceAccount: { ...account, private_key: gcp.createServiceAccount('other').private_key } }).wrap(key, ctx)).rejects.toThrow(/Google refused the service account/);

      await expect(new GcpKmsProvider(spec, {}).unwrap(wrapped, ctx)).rejects.toThrow(/no way to sign in/);

      // A rotated key still opens what the older version wrapped; destroying takes every version.
      gcp.rotate(path);
      const newer = await server.wrap(key, ctx);
      expect(await server.unwrap(wrapped, ctx)).toEqual(key);
      expect(await server.unwrap(newer, ctx)).toEqual(key);
      await server.destroy();
      expect(gcp.keyStates(path)).toEqual(['DESTROY_SCHEDULED', 'DESTROY_SCHEDULED']);
      await expect(server.unwrap(newer, ctx)).rejects.toThrow(/FAILED_PRECONDITION/);
    } finally {
      await gcp.stop();
    }
  });
});
