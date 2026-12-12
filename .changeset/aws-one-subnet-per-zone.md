---
"radius": patch
---

**Fixed:** AWS environment setup now picks one subnet in each availability zone and refuses a second subnet in a zone that already has one. Amazon ElastiCache Serverless puts a VPC endpoint in the subnets, and a VPC endpoint takes one subnet per zone, so two subnets in one zone made Redis caches fail with "Invalid subnetIds". Setup also refuses an EKS cluster name that isn't valid before it claims the GitHub account or starts any work.
