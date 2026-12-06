# ParikshaHub (minimum-level submission)

Platform core for the Saptagiri State Recruitment Board exam: applications, idempotent fee payment, deterministic seat allocation, admit cards, answer-sheet scan ingestion, versioned answer keys and re-scoring.

**Scope:** this is a _minimum-to-be-considered_ submission. No public deployment and no walkthrough video were made (live URL: not provided, video: not provided). See `docs/solution.md` for exactly what is and is not built.

## Requirements

Docker with Docker Compose. Node.js 20+ is only needed to run the tests from your own machine.

## Quick start (one command)

```bash
git clone <REPO_URL>
cd parikshahub
docker compose up --build -d
```

Wait about 30 seconds. The `migrate` container creates the tables and exits (that is normal). Check:

```bash
docker compose ps
```

## What starts

| Component            | Address                                         | Role                                               |
| -------------------- | ----------------------------------------------- | -------------------------------------------------- |
| application-service  | http://localhost:3001                           | applicants, payments callback, centres, allocation |
| admit-card-service   | http://localhost:3002                           | admit card status, QR verification                 |
| scoring-service      | http://localhost:3003                           | hub upload ingestion, answer keys, results         |
| simulators           | http://localhost:3004                           | fake payment gateway and scanning hub              |
| admit-card-worker x2 | none                                            | generates admit cards from a queue                 |
| scoring-worker x2    | none                                            | scores sheets and re-scores on a revised key       |
| PostgreSQL           | localhost:5432                                  | data                                               |
| RabbitMQ             | http://localhost:15672 (guest / guest)          | broker and queues                                  |
| MinIO                | http://localhost:9001 (minioadmin / minioadmin) | object storage for sheets and PDFs                 |

Each service has `GET /health`.

## Run the tests

The scenario runner runs on your machine and talks to the running stack.

```bash
npm install
cp .env.example .env
npm run test:unit        # unit tests: scoring and normalisation maths
npm run test:scenarios   # scenarios 1, 2, 4, 7, 10 end to end, plus invariant checks
```

WARNING: the scenario runner empties the database tables at the start (`TRUNCATE`). Do not run it against data you want to keep.

Scenario 4 kills and restarts `admit-card-worker` with `docker compose`, so run the runner from the project folder.

## Scale or kill a single component

```bash
docker compose up -d --scale scoring-worker=4      # more scoring workers
docker compose up -d --scale admit-card-worker=4   # more admit-card workers
docker compose kill -s SIGKILL scoring-worker      # kill them
docker compose start scoring-worker                # bring them back
```

Messages are only acknowledged after the work is done, so a killed worker's message is redelivered to another worker.

## Watch queues and the dead-letter queue

Open http://localhost:15672 (guest / guest), then Queues. Failed messages are retried 5 times with waits of 2s, 4s, 8s and 16s, then parked in `q.dead_letter`. To try it, publish the payload `not json` to `q.scoring.batch`.

## Demo console

`public/index.html` is a small page for clicking through the scenarios. Open the file directly in a browser while the stack is running. It calls the services on localhost.

## Demo logins

None. There is no authentication in this version (see limitations in `docs/solution.md`).

## Links

- Live URL: not provided (not deployed)
- Video: not provided
- Solution document: `docs/solution.md`
