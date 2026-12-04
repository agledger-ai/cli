// Preloaded with `node --import`: a host whose OpenSSL FIPS provider is active,
// as Node.js measures it there. An Ed25519 key refuses to load, an EdDSA
// verify() throws, and getFips() reports 1; everything else is real. Node's own
// crypto.setFips(true) is no stand-in: without the provider loaded it breaks
// SHA-256 as well, which a real FIPS provider permits.
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const realCreatePublicKey = crypto.createPublicKey;
const realVerify = crypto.verify;
const isEdSpki = (input) => {
  const key = input && typeof input === 'object' && 'key' in input ? input.key : input;
  if (key instanceof Uint8Array) return key.length === 44 && Buffer.from(key).subarray(0, 12).equals(ED25519_SPKI_PREFIX);
  return key && typeof key === 'object' && key.crv === 'Ed25519';
};
crypto.getFips = () => 1;
crypto.createPublicKey = (input) => {
  if (isEdSpki(input)) {
    const err = new Error('error:1E08010C:DECODER routines::unsupported: Failed to read asymmetric key');
    err.code = 'ERR_OSSL_UNSUPPORTED';
    throw err;
  }
  return realCreatePublicKey(input);
};
crypto.verify = (algorithm, data, key, signature) => {
  const k = key && typeof key === 'object' && 'key' in key ? key.key : key;
  if (k && typeof k === 'object' && k.asymmetricKeyType === 'ed25519') {
    const err = new Error('error:03000096:digital envelope routines::operation not supported for this keytype');
    err.code = 'ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE';
    throw err;
  }
  return realVerify(algorithm, data, key, signature);
};
syncBuiltinESMExports();
