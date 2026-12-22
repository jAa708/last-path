# Map format

A map is CSV text. The first line is always `type,id,name,extra`. Lines that start with `#` are comments.

| type | id | name | extra |
|---|---|---|---|
| `service` | a short id, `payroll` | the name the business uses | `users=1200;costPerHour=9000` (both optional) |
| `ci` | the item's short name, as it appears in Jira changes | a readable name | `type=Database;dc=Site A` (both optional) |
| `group` | an id, `g-pay-db` | a readable name | `k=1`, the number that must stay up |
| `member` | the group's id | one item id, or `a+b` for two items that only work together | |
| `depends` | the service's id | one item id or one group id it needs | |

An id has no spaces. Write one `member` line per member and one `depends` line per thing a service needs. Put a name that
contains a comma in double quotes.

## Example

Payroll needs one of two databases, one of two application servers and the shared core network.

```csv
type,id,name,extra
service,payroll,Payroll,
ci,pay-db-1,Payroll database 1,type=Database;dc=Site A
ci,pay-db-2,Payroll database 2,type=Database;dc=Site B
ci,pay-app-1,Payroll app 1,type=Server
ci,pay-app-2,Payroll app 2,type=Server
group,g-pay-db,Payroll databases,k=1
member,g-pay-db,pay-db-1
member,g-pay-db,pay-db-2
group,g-pay-app,Payroll app servers,k=1
member,g-pay-app,pay-app-1
member,g-pay-app,pay-app-2
depends,payroll,g-pay-db
depends,payroll,g-pay-app
depends,payroll,g-core
```

`g-core` is not defined here. It is already on the map, so the draft points to it.

If nobody said how many must stay up, leave `k` out. The draft then assumes 1 and lists the group as a fact to confirm.

## Reading infrastructure code

- Replicas, auto scaling groups and node pools are groups. The minimum that must stay up is a decision, not the current
  count. Three replicas may need one or two: ask, or leave `k` out.
- Two items in the same zone, rack or power feed do not protect each other from work on that zone. Add the zone as an item
  and join it to each path: `web-1+zone-a`.
- A load balancer, a DNS zone or a sign-in service that everything uses is an item on its own.
