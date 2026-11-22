# Blob storage implementation plan

## N1 shared storage

Depends on W3. N1 delivers the storage part of W11.

1. Define the server's storage contract and deployment settings.
2. Exercise the same upload, resume, verification, range, copy and cleanup rules on the directory and S3 implementations.
3. Bind Drive and the Univer Server SDK to the selected store. Exercise uploads, conversions, editing and upgrades using their normal entry points.
4. Verify an offline move of existing file bytes, including reruns and conflicts.
5. Run AT-14, the SeaweedFS and cloud-store qualifications, and `pnpm verify`. Record the results in [issue #6](https://github.com/dream-num/open-workspace/issues/6).

W11 separately covers the read-only Nextcloud prototype.
