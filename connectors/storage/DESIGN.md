# Blob storage design

Drive owns the catalog, permissions and references to file content. The [storage contract](../../platform/server-core/src/storage.ts) gives the server a named area for each kind of object. Within an area a key is a plain, stable name. Renaming or moving a Drive entry leaves its bytes in place.

## Writing and reading

A writer begins an upload and streams bytes in order. Its saved state records the offset and lets a later process resume at the number of bytes actually stored. A commit measures size and SHA-256 and checks any expected values before making the object readable. Publishing and copying both require an unused destination key. A competing writer receives a conflict and the original remains readable. Reads can return the whole object or an inclusive byte range.

The [directory store](local.ts) stages uploads in the area's `.pending` folder. At commit it takes a private copy, verifies it and links it under the final key. Old installations keep their files under `blobs/`. The [S3 store](s3.ts) uploads parts to a private staging key, verifies the completed staging object and copies it to the final key using a conditional write. The store lists only committed keys.

Drive records the verified key in the same database transaction as the change to the file. It removes superseded bytes after that transaction commits. Its sweep checks old objects against the catalog before removing unreferenced ones.

Offline storage moves, cluster conversion and backup use the same explicit [workspace area inventory](index.ts), including inactive applications and the SDK namespaces. Extend that inventory when introducing a persistent area. The external revocation journal stays independent of the backup. Both moves share the same copy and readback verification. Both stream the SHA-256 of each source and destination, including keys already present after an interrupted transfer. A mismatch stops the move before the workspace switches stores.

## Office files and sheet blocks

The API passes the same S3 client, bucket and deployment prefix to the Univer Server SDK. The SDK owns its object layout and metadata. The [installation guide](../../docs/guides/installation.md#choosing-file-storage) lists the locations to back up and the database formats a deployment keeps after an upgrade.

## Qualification

The storage contract runs on disk and on an S3 test server. The same checks can run on a SeaweedFS gateway. N1 also passes the Drive and Office acceptance scenarios in [the roadmap](../../docs/roadmap.md#several-machines). Its qualification on a cloud store is left to [the second phase](../../docs/roadmap.md#the-second-phase) ([decision 0065](../../docs/decisions/0065-the-second-phase-has-one-list.md)).
