---
"radius": patch
---

**Fixed:** AWS deploys now keep the key Radius uses to recognize unchanged passwords and other write-only values across runs, so an unchanged redeploy no longer sends them to AWS again. Amazon MQ for RabbitMQ rejected those resends. A deploy whose saved state was made with a key that is no longer available now stops before deploying, with steps to recover.
