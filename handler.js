const { execFileSync } = require("child_process");
const { writeFileSync, unlinkSync, mkdirSync } = require("fs");
const path = require("path");
const AWS = require("aws-sdk");

const s3 = new AWS.S3();
const KMS_KEY_ID = process.env.KMS_KEY_ID;

/**
 * Move file to new prefix with explicit KMS encryption.
 */
async function moveFile(bucket, sourceKey, destPrefix, avStatus) {
  const destKey = sourceKey.replace('unscanned/', destPrefix);
  
  console.log(`Moving file from ${sourceKey} to ${destKey}`);
  
  await s3.copyObject({
    Bucket: bucket,
    CopySource: encodeURIComponent(`${bucket}/${sourceKey}`),
    Key: destKey,
    ServerSideEncryption: 'aws:kms',
    SSEKMSKeyId: KMS_KEY_ID,
    MetadataDirective: 'REPLACE',
    Tagging: `av-status=${avStatus}`,
    TaggingDirective: 'REPLACE',
  }).promise();
  
  console.log(`Copied to ${destKey} with KMS key ${KMS_KEY_ID}`);
  
  await s3.deleteObject({
    Bucket: bucket,
    Key: sourceKey,
  }).promise();
  
  console.log(`Deleted original file ${sourceKey}`);
  return destKey;
}

module.exports.virusScan = async (event, context) => {
  if (!event.Records) {
    console.log("Not an S3 event invocation!");
    return;
  }

  for (const record of event.Records) {
    // Handle SQS-wrapped S3 events
    let s3Record = record;
    if (record.body) {
      // This is an SQS message wrapping an S3 event
      try {
        const sqsBody = JSON.parse(record.body);
        if (sqsBody.Records && sqsBody.Records[0] && sqsBody.Records[0].s3) {
          s3Record = sqsBody.Records[0];
        }
      } catch (parseErr) {
        console.log('Failed to parse SQS body as S3 event:', parseErr);
      }
    }

    if (!s3Record.s3) {
      console.log("Not an S3 Record!");
      continue;
    }

    const bucket = s3Record.s3.bucket.name;
    const key = decodeURIComponent(String(s3Record.s3.object.key).replace(/\+/g, " "));

    console.log('getting the file', key, s3Record);

    // get the file
    const s3Object = await s3
      .getObject({
        Bucket: bucket,
        Key: key,
      })
      .promise();
      
    console.log('got the file', key);

    // write file to disk (ensure directory exists and avoid path traversal)
    const base = path.basename(key);
    const tmpDir = "/tmp";
    mkdirSync(tmpDir, { recursive: true });
    const tmpFile = path.join(tmpDir, base);
    writeFileSync(tmpFile, s3Object.Body);

    console.log('wrote the file');
    
    try {
      // scan it using engine under /opt and DBs under /opt/share/clamav
      execFileSync('/opt/bin/clamscan', [
        `--database=/opt/share/clamav`,
        tmpFile,
      ], { stdio: 'inherit', env: { ...process.env, LD_LIBRARY_PATH: '/opt/lib' } });

      console.log('file is clean, moving to clean/');

      await moveFile(bucket, key, 'clean/', 'clean');

      console.log('moved file to clean/');
    } catch(err) {
      console.log('err', err);
      if (err.status === 1) {
        // Move to dirty folder
        console.log('file is dirty, moving to dirty/');
        await moveFile(bucket, key, 'dirty/', 'dirty');
        console.log('moved file to dirty/');
      } else {
        // Re-throw non-virus errors
        throw err;
      }
    }

    // delete the temp file
    try { unlinkSync(tmpFile); } catch {}
  }
};
