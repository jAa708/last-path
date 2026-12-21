# Import the demo service map into Assets

If your services already link to the items they need, go straight to **Last Path setup → Read the map
from Assets**. Preview one service and check the suggested groups with its owner. You can leave all
minimums in Last Path. The starter below is for a sandbox where you want to see a complete map in Assets.

## What you import

The [schema and mapping](assets-starter-schema.json) creates three object types in an empty Assets schema.
The [data file](assets-starter-data.json) supplies the fictional [demo map](../src/engine/demo.js).
Each type uses a unique **Name** as its label and import identifier. References point from the object
to what it needs and can hold several values.

| Object type | Attributes | Example to check after import |
|---|---|---|
| Configuration item | **Kind** and **Data centre** (text), **Runs on** (items) | `pay-db-1` runs on `san-a`. Losing either breaks that path. |
| Redundancy group | **Minimum running** (integer), **Members** (items) | Store web farm needs 2 of its 4 servers. Payroll database needs 1 of its 2 database paths. |
| Business service | **Users**, **Cost per hour**, **Off-hours cost per hour** (integers), **Depends on groups**, **Depends on items** | Reporting needs Core switches, `dwh-1` **and** `san-b`. The last two are different parts of the service. Leave any group suggestion for them unconfirmed. |

The rates are illustrative. The import contains no Jira work items, dates or windows.

## Load both JSON files with the Assets Imports REST API

These are request bodies for an Assets **external import**. The administrator runs the import, which writes to
Assets. Last Path itself has read-only Assets access. Keep the token in your local API client's secret store.
Only use the Atlassian endpoints in the [Imports workflow](https://developer.atlassian.com/cloud/assets/imports-rest-api-guide/workflow/).

1. In a sandbox, create an empty Assets schema named **Last Path starter** and an external import source in it.
   Generate a container token for that source. Use a fresh source. The type and attribute external IDs must be
   unique across schemas, as described in the [mapping guide](https://developer.atlassian.com/cloud/assets/imports-rest-api-guide/schema-and-mapping/).
2. Send `GET https://api.atlassian.com/jsm/assets/v1/imports/info` with that token as Bearer authorization.
   Use the same authorization and `Accept: application/json` throughout. Use `Content-Type: application/json`
   for request bodies. Follow the returned links unchanged.
3. Check `GET links.getStatus`. For a new source with `MISSING_MAPPING`, send `PUT links.mapping` with
   **assets-starter-schema.json** as the entire body. Inspect the reply for errors. Check `links.getStatus`
   again and proceed only at `IDLE`.
4. Send `POST links.start` without a body. From **this response**, take `links.submitResults` and send it a
   `POST` with **assets-starter-data.json**. It already marks the single data chunk complete.
5. Follow `GET links.getExecutionStatus` from the start response until `DONE`. Check for `progressResult.result`
   of `OK` and review any object errors. Check the examples above in Assets, especially the reference lists.
   If a reference is missing, compare its target's **Name** with the data and check the attribute mapping
   before connecting. The [offline test](../test/v4/assets-starter.test.mjs) checks the files and Last Path's
   reader against recorded field definitions. It cannot confirm an import on your site.

## Preview in Last Path

1. Choose **Last Path starter** and **Business service**. Map **Item type** to **Kind** and **Location** to
   **Data centre**. Match the four numbers by name. Keep all four reference attributes selected.
2. Click **Preview**. The [data file](assets-starter-data.json) contains 45 items + 19 groups + 8 services
   = 72 objects. Check the counts and the effect on tracked changes before choosing **Replace the service map**.
   This replaces the whole map. Everyone who can use Last Path can see it.
3. For an existing schema without group objects, review **Suggested redundancy groups**. For example, if a
   store links directly to interchangeable web servers, select the **Minimum running** its owner confirms and
   choose **Update preview**. Leave **Require all (no group)** when the items are all needed. Confirmed choices
   stay in Last Path and apply on each successful re-read. If membership changes, choose **Change Assets
   settings → Clear group choices → Preview**. Review all the groups again before accepting a new map.
