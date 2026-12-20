/**
 * S3-compatible storage for link mode, built only from explicit configuration.
 *
 * - No ambient configuration: credentials, region and endpoint are passed in, so the AWS credential
 *   chain, profiles, shared config files and `AWS_*` environment variables are never consulted for them.
 *   There is no default endpoint other than the regional AWS S3 one derived from the given region, and
 *   no provider-specific (for example R2) default.
 * - Objects are private (no ACL is set; the bucket must block public access) and are written as
 *   `application/octet-stream` with `Content-Disposition: attachment`, no filename and no metadata.
 * - Presigned GET links expire after at most 900 seconds and force the same download headers.
 *
 * Creating the storage builds a client object but opens no connection; nothing happens at import time.
 * Errors thrown here carry fixed text only: never a key, URL, bucket or credential.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { MAX_LINK_TTL_SECONDS, type AttachmentStorage } from "./storage.js";

export interface S3AttachmentStorageConfig {
  /** Bucket name (3 to 63 characters, lower case). The bucket must block public access and expire the key prefix. */
  bucket: string;
  /** Signing region, for example `eu-central-1`. Required: there is no fallback to the environment. */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** `https://` origin of an S3-compatible service, without a path (a path is rejected). Default: `https://s3.<region>.amazonaws.com`. */
  endpoint?: string;
  forcePathStyle?: boolean;
  /** Server-side encryption requested on upload. Omitted by default. */
  serverSideEncryption?: "AES256" | "aws:kms";
  /** Replaces the HTTP handler. For tests, so no request leaves the process. */
  requestHandler?: S3ClientConfig["requestHandler"];
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[a-z0-9-]{2,32}$/;
const CREDENTIAL = /^[\x21-\x7e]{1,2048}$/;
const OBJECT_KEY = /^[A-Za-z0-9_/-]{1,512}$/;

function invalid(): Error {
  return new Error("Invalid S3 attachment storage configuration.");
}

function checkedEndpoint(config: S3AttachmentStorageConfig): string {
  const endpoint = config.endpoint ?? `https://s3.${config.region}.amazonaws.com`;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw invalid();
  }
  // Only an origin is accepted: a path would be dropped silently, so it is refused (a lone "/" is the root).
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname !== "/"
  ) {
    throw invalid();
  }
  return url.origin;
}

export function createS3AttachmentStorage(config: S3AttachmentStorageConfig): AttachmentStorage {
  if (
    !BUCKET.test(config.bucket) ||
    !REGION.test(config.region) ||
    !CREDENTIAL.test(config.accessKeyId) ||
    !CREDENTIAL.test(config.secretAccessKey) ||
    (config.sessionToken !== undefined && !CREDENTIAL.test(config.sessionToken))
  ) {
    throw invalid();
  }
  const endpoint = checkedEndpoint(config);

  const clientConfig: S3ClientConfig = {
    region: config.region,
    endpoint,
    forcePathStyle: config.forcePathStyle === true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      ...(config.sessionToken === undefined ? {} : { sessionToken: config.sessionToken }),
    },
    // Pin everything the SDK would otherwise read from the environment or shared config files.
    useDualstackEndpoint: false,
    useFipsEndpoint: false,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 2,
  };
  if (config.requestHandler !== undefined) clientConfig.requestHandler = config.requestHandler;
  const client = new S3Client(clientConfig);
  const bucket = config.bucket;

  const checkKey = (key: string): void => {
    if (!OBJECT_KEY.test(key)) throw invalid();
  };

  return {
    async put(key, bytes, signal) {
      checkKey(key);
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: bytes,
          ContentLength: bytes.byteLength,
          ContentType: "application/octet-stream",
          ContentDisposition: "attachment",
          CacheControl: "private, no-store",
          ...(config.serverSideEncryption === undefined ? {} : { ServerSideEncryption: config.serverSideEncryption }),
        }),
        signal === undefined ? undefined : { abortSignal: signal },
      );
    },

    async presignGet(key, expiresInSeconds) {
      checkKey(key);
      if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > MAX_LINK_TTL_SECONDS) {
        throw invalid();
      }
      return getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ResponseContentType: "application/octet-stream",
          ResponseContentDisposition: "attachment",
          ResponseCacheControl: "private, no-store",
        }),
        { expiresIn: expiresInSeconds },
      );
    },

    async remove(key, signal) {
      checkKey(key);
      await client.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key }),
        signal === undefined ? undefined : { abortSignal: signal },
      );
    },
  };
}
