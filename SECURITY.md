# Security

AlgoAlgo runs a public site and API (https://algoalgo.algo.xyz). If you find a vulnerability in it
or in this code, please report it privately: on this repository's **Security** tab, choose
**Report a vulnerability**. Please don't open a public issue for it.

Useful to include: what you found, how to reproduce it, and what an attacker could do with it.
We aim to answer within a few days.

In scope: the API and websocket (`adx/api`), ingest and decoders, the deploy files in `deploy/`,
and the web app. Out of scope: Nodely, Hyperliquid, NFDomains and the other services the site
reads from, and denial of service by sheer volume.

Please don't test against the live site in ways that could degrade it for others (load tests,
floods, scanners). Run the stack locally instead: see the README.
