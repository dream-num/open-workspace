# Installing a workspace server

What a server needs, which database to choose, and how to keep and move its data. Running a copy on one's own machine is in the [README](../../README.md#run-locally); licenses, accounts and modules are set as it says there.

## What a server keeps

| Where | What |
| --- | --- |
| The database | The file catalog and the content of documents, users, their identities and sessions, sign-ins under way; the Univer Server SDK's records of documents and conversions |
| The data directory, `WORKSPACE_DATA` (`.data` by default) | The bytes of uploaded files (`blobs/`), the files the SDK converts and makes (`files/`), and with SQLite the databases themselves |
| An S3-compatible object store, with `WORKSPACE_STORAGE=s3` | Instead of the data directory: the bytes of uploaded files (`<prefix>/blobs/`), the files the SDK converts (`<prefix>/univer/files/`) and, on PostgreSQL, the blocks of sheets (`<prefix>/univer/blocks/`) |

A server on PostgreSQL still has a data directory, for the bytes, unless they are in an object store. Several servers on one database are not supported yet: they need the bytes in an object store, which is built (N1), and collaboration across servers (N4).

## Choosing the database

**SQLite**, the default, needs nothing installed: the workspace's data is `workspace.sqlite` in the data directory, and the SDK's is `collaboration.sqlite` beside it. It suits one server on one machine, a NAS or a small team. Writes take turns, so a large organization writing all day is better served by PostgreSQL.

**PostgreSQL** suits a deployment that has PostgreSQL already, wants its database looked after with the tools an operations team knows, or will run more than one server once that is supported. It needs PostgreSQL 15 or later ([platform/database/DESIGN.md](../../platform/database/DESIGN.md#settled)).

The choice is made at installation ([decision 0004](../decisions/0004-postgresql.md)); moving from SQLite to PostgreSQL later is a command, below. There is no way back from PostgreSQL to SQLite.

## Settings

| Variable | Is |
| --- | --- |
| `WORKSPACE_DATA` | The data directory |
| `WORKSPACE_DATABASE` | `sqlite`, the default, or `postgres`. Anything else stops the server at start |
| `WORKSPACE_SECRET_KEY` | The key the secrets kept in the database are sealed with, 32 bytes in base64 (`openssl rand -base64 32`). Without it a server keeps one in the data directory, `secret.key`. Several servers on one PostgreSQL are given the same key |
| `WORKSPACE_CONFIG_FILE` | A JSON file of settings by key, such as `{"files.maxUploadMegabytes": 512}`, read before the variables, which override it |
| `WORKSPACE_STORAGE` | Where the bytes of files are kept: `local`, the default, in the data directory, or `s3`, in an S3-compatible object store, below. Anything else stops the server at start |
| `WORKSPACE_DATABASE_URL` | With `postgres`: the database's address, `postgres://user:password@host:5432/name`. Options such as `?sslmode=require` go at its end. It holds a password, so it goes in `.env.local` or the deployment's secrets, never in a file that is committed |
| `WORKSPACE_WEB_ROOT` | The built page (`pnpm build`, the `dist` folder) for the server to hand out at `/`, so that one process is the whole workspace. Without it the server answers its API alone and something else serves the page |
| `WORKSPACE_WORKER` | Whether this process also delivers events and runs tasks: `embedded`, the default, beside the API; `off`, the API alone; `only`, the worker alone, listening for no requests. Processes on one database share the queues, so a deployment can run its API in some processes and its worker in others ([decision 0021](../decisions/0021-tasks-events-and-audit.md)) |
| `WORKSPACE_WORKER_INTERVAL` | How often, in milliseconds, the worker looks for work nobody told it of: 1000 by default |
| `HOST`, `PORT` | Where the server listens: `127.0.0.1:3010` by default. A server reached from other machines listens on `0.0.0.0`, behind a proxy that holds the TLS certificate |
| `UNIVER_LICENSE`, `UNIVER_LICENSE_KEY` | The deployment's own Univer license pair, both or neither. Without them the server uses the development license that comes with the repository ([decision 0007](../decisions/0007-development-license.md)) |
| `WORKSPACE_APPLE_APPS`, `WORKSPACE_ANDROID_APPS` | The iOS and Android apps that open the workspace's links, as `TEAMID.bundle.id` and `package@SHA-256 fingerprint`, comma-separated. The server then answers the files Apple and Android read for them; without them it answers 404 |
| `WORKSPACE_FEATURES` | Read by `pnpm install`, `pnpm features` and the image's build, not by the server: the features to install besides the core, comma-separated, or `all`. Without it a terminal asks, and without a terminal everything is installed |

### An object store

With `WORKSPACE_STORAGE=s3` the bytes of files go to an S3-compatible object store: SeaweedFS (Apache-2.0) on one's own machines, or a cloud's store ([decision 0047](../decisions/0047-bytes-behind-blob-storage.md)). Make the bucket first; the server does not make it.

| Variable | Is |
| --- | --- |
| `WORKSPACE_S3_BUCKET` | The bucket. Required |
| `WORKSPACE_S3_ENDPOINT` | The store's address, such as `http://seaweedfs:8333`. None for Amazon S3 |
| `WORKSPACE_S3_REGION` | The bucket's region: `us-east-1` by default, which most stores of one's own accept |
| `WORKSPACE_S3_PREFIX` | Put in front of every key, so that the workspace can share a bucket |
| `WORKSPACE_S3_PATH_STYLE` | `true` addresses the bucket in the path, as most stores of one's own need; on by default when an address is given |
| `WORKSPACE_S3_ACCESS_KEY_ID`, `WORKSPACE_S3_SECRET_ACCESS_KEY` | The key pair, both or neither. Without them the client finds one where AWS's tools look: the environment, a profile, the machine's role. The secret goes in `.env.local` or the deployment's secrets |

The key pair needs `GetObject`, `PutObject`, `DeleteObject`, `ListBucket`, `ListBucketMultipartUploads` and `AbortMultipartUpload` on the bucket. Keep versioning off, and add an `AbortIncompleteMultipartUpload` rule of a week; the workspace removes what it leaves itself, and the rule takes what a crash leaves. A store that does not answer makes uploads, downloads and conversions fail with the reason, while editing goes on.

To move a server that kept its bytes in the data directory, stop it, set the object store's variables, and run `pnpm storage:move`: it copies every file's bytes under the same key, can be run again after an interruption, and changes nothing in the data directory. Then start the server with them. The files the SDK converted are made again; on PostgreSQL the blocks of sheets stay in the database, and the server says so at start.

Each module's settings are variables too, `WORKSPACE_<MODULE>_<NAME>`, such as `WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES`; Admin lists them all with their variables. A value that does not fit its setting stops the server with the reason, and a `WORKSPACE_` variable that no setting reads is reported when the server starts, with the name it was probably meant to be.

### Language and region

Set these variables on the deployment before it starts. Admin › Account › Language and region shows the deployment values and lets an organization administrator set defaults and locks for that organization.

| Variable | Value |
| --- | --- |
| `WORKSPACE_I18N_DEFAULT_UI_LOCALE` | The default language of menus and messages. It defaults to `en-US`. |
| `WORKSPACE_I18N_DEFAULT_FORMAT_LOCALE` | A BCP 47 format locale supported by the runtime, such as `de-DE`. It defaults to `en-US`. |
| `WORKSPACE_TIME_DEFAULT_ZONE` | An IANA time zone, such as `Asia/Tokyo`. It defaults to `UTC`. |
| `WORKSPACE_I18N_SUPPORTED_UI_LOCALES` | A comma-separated list of interface languages the deployment offers, such as `en-US,zh-CN`. At least one needs a usable pack. |
| `WORKSPACE_I18N_FALLBACK_UI_LOCALE` | A fallback language with a complete pack. It defaults to `en-US`. |
| `WORKSPACE_I18N_CATALOG_MODE` | `bundled` selects the language packs shipped with the release. |

English and Simplified Chinese have usable interface packs. The organization can narrow the deployment's choices. Format locales and time zones use their own validation. An empty list, an invalid zone or an unavailable default or fallback stops startup with the variable name.

## Running it in a container

The repository's `Dockerfile` builds one image with the server and the built page; `compose.yaml` runs it beside PostgreSQL:

```sh
POSTGRES_PASSWORD=… docker compose up -d
```

The page is then at http://localhost:3010. The image keeps its data directory in the volume `/data`, listens on port 3010, and is built with 8 GB of memory available, which the editors' build needs. Without `WORKSPACE_DATABASE` it uses SQLite in `/data`:

```sh
docker build -t open-workspace .
docker run -d --init -p 127.0.0.1:3010:3010 -v workspace-data:/data open-workspace
```

The image holds every feature; `docker build --build-arg WORKSPACE_FEATURES=office,mail .` holds the core and those.

Both examples open the port on the machine itself only. A workspace without accounts (`WORKSPACE_AUTH=local`) lets whoever reaches it in as its owner, so a server for other people sets up accounts first ([accounts.md](accounts.md)), sits behind a proxy with TLS, and has `WORKSPACE_URL` set to the address they open.

## Health and request ids

Whatever runs the server asks it, without signing in:

| Address | Answers |
| --- | --- |
| `GET /workspace-api/health/live` | 200 while the process serves requests. A process that stops answering is restarted |
| `GET /workspace-api/health/ready` | 200 while the database answers and the server is not shutting down, otherwise 503 with the reason. Traffic goes only to a ready server |

The image's own health check asks `/health/ready`. On `SIGTERM` the server answers `/health/ready` with 503, stops taking new requests, finishes those under way, closes its modules and database, and exits with 0.

Every answer carries `x-request-id`: the one a proxy in front sent, when it is up to 128 letters, digits and `.`, `_`, `:` or `-`, or else one the server made. Capabilities see it as the request's id, so what they record can be found from the request.

## Links to files

`https://<workspace>/d/<id>` is the link to a file, folder or project: the server answers it with the page, which opens it at its own address. iOS and Android apps that the deployment names in `WORKSPACE_APPLE_APPS` and `WORKSPACE_ANDROID_APPS` open these links themselves, once the system has read `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` from the workspace's address. A proxy in front passes `/d/` and `/.well-known/` to the server with the rest.

## Setting up PostgreSQL

Make a role and an empty database it owns:

```sql
CREATE ROLE workspace LOGIN PASSWORD '…';
CREATE DATABASE workspace OWNER workspace;
```

The server makes its tables when it first starts, and later releases add theirs the same way: each step runs once, and two servers starting at once run it once. The workspace's tables are in the schema the connection's search path gives, `public` by default; the SDK makes a schema `collaboration` of its own in the same database, so the role needs `CREATE` on the database, which the owner has.

Then start the server with:

```
WORKSPACE_DATABASE=postgres
WORKSPACE_DATABASE_URL=postgres://workspace:…@db.example.com:5432/workspace
```

An address nothing answers at, or a password that is refused, stops the server at start with the driver's reason, without repeating the address.

For development, `pnpm postgres` starts a PostgreSQL from the `embedded-postgres` package with its data in `.data/postgres`, and prints the two lines to set.

## Backing up

- **SQLite.** Stop the server and copy the whole data directory. A copy taken while the server writes may not open.
- **PostgreSQL.** Back up the database with the tools for it, such as `pg_dump`, and the data directory with it. The catalog names the bytes in `blobs/`, so the two are restored together.
- **An object store.** Back up the bucket with the database, by the store's own replication or a copy of the prefix, and restore them together: the catalog names each file's bytes by their key.
- **The secret key**, `WORKSPACE_SECRET_KEY` or the data directory's `secret.key`, is backed up with them, and kept apart from the database's copies: without it the secrets kept in the database cannot be opened.

## Moving from SQLite to PostgreSQL

1. Upgrade first: start the server of the release you are moving with on the SQLite data once, and stop it.
2. Make an empty PostgreSQL database, as above.
3. Run, with the server stopped:

   ```
   WORKSPACE_DATA=.data WORKSPACE_DATABASE_URL=postgres://… pnpm db:move
   ```

   It copies the workspace's tables in one transaction and counts the rows on both sides. It reads the SQLite database and changes nothing in it. A database that already holds workspace data is refused.
4. Start the server with `WORKSPACE_DATABASE=postgres`, the same `WORKSPACE_DATABASE_URL` and the same `WORKSPACE_DATA`, which keeps the uploaded bytes.

The SDK's records are not moved: they are the records of Office conversions, which are made again the next time a file is converted. Documents edited together in real time, once collaboration is built (W8), will need the SDK's own export; until then the command refuses a data directory that holds any, and says so.
