# Blob storage implementation plan

## N1 shared storage

Depends on W3. N1 delivers the storage part of W11.

1. Define the server's storage contract and deployment settings.
2. Exercise the same upload, resume, verification, range, copy and cleanup rules on the directory and S3 implementations.
3. Bind Drive and the Univer Server SDK to the selected store. Exercise uploads, conversions, editing and upgrades using their normal entry points.
4. Verify an offline move of existing file bytes, including reruns and conflicts.
5. Run AT-14, the SeaweedFS and cloud-store qualifications, and `pnpm verify`. Record the results in [issue #6](https://github.com/dream-num/open-workspace/issues/6). AT-14, SeaweedFS and `pnpm verify` are done. The cloud store is run by hand with the workflow **Cloud store qualification** (`.github/workflows/storage-cloud.yml`) on the main branch, with a test bucket's address and key pair in the protected `cloud-storage-ci` environment as the secrets `CLOUD_S3_ENDPOINT`, `CLOUD_S3_BUCKET`, `CLOUD_S3_ACCESS_KEY_ID` and `CLOUD_S3_SECRET_ACCESS_KEY`. That run is left to [the second phase](../../docs/roadmap.md#the-second-phase) by [decision 0065](../../docs/decisions/0065-the-second-phase-has-one-list.md); N1 is done without it.

W11 separately covers the read-only Nextcloud prototype.
