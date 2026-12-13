import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NcloudClient } from "../client/ncloud-client.js";
import { defineTool } from "./_tool.js";
import { cidrMessage, maxLenMessage } from "./_messages.js";

import { reqField } from "./_zod.js";

export interface RouteTableToolOptions {
  /** Transit VPC 를 등록하는 존(민간·금융)이면 경로 대상에 TRANSITVPCCONNECT 를 안내한다. */
  transitVpc?: boolean;
}

export function registerRouteTableTools(server: McpServer, client: NcloudClient, opts: RouteTableToolOptions = {}): void {
  // 경로 대상 TRANSITVPCCONNECT: 공식 가이드(addRoute/removeRoute, 2026-11-24 판)는 NATGW | VPCPEERING | VGW 만 적지만,
  // 2026-12-09 민간존 실호출에서 Spoke VPC Route Table 에 추가·삭제가 성공했다(그 전에는 오류 908, Ncloud 티켓으로 수정 배포).
  // 서버 오류 메시지의 다른 허용값(SSLVPN, POGW, ONPREMLINK)은 동작을 확인하지 않아 안내하지 않는다. 값 검증은 하지 않는다(z.string).
  const targetTypes = opts.transitVpc ? "NATGW | VPCPEERING | VGW | TRANSITVPCCONNECT" : "NATGW | VPCPEERING | VGW";
  const transitTypeNote = opts.transitVpc
    ? ". TRANSITVPCCONNECT = Transit VPC Connect (routes a Spoke VPC to the Transit VPC; works via the API since 2026-12, not yet listed in the API guide)"
    : "";
  const targetNoDesc = opts.transitVpc
    ? "Target instance number (for TRANSITVPCCONNECT: transitVpcConnectInstanceNo from ncloud_list_transit_vpc_connects)"
    : "Target instance number";
  // ─── Query Tools ───────────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_list_route_tables",
    "List all route tables in the current region",
    {
      routeTableNoList: z.array(z.string()).optional().describe("Filter by route table numbers"),
      routeTableName: z.string().optional().describe("Filter by route table name"),
      vpcNo: z.string().optional().describe("Filter by VPC number"),
      supportedSubnetTypeCode: z.string().optional().describe("Filter by supported subnet type (PUBLIC, PRIVATE)"),
    },
    async (params) => {
      return client.request("/vpc/v2/getRouteTableList", params);
    }
  );

  defineTool(
    server,
    "ncloud_get_route_table_detail",
    "Get detailed information about a specific route table",
    {
      routeTableNo: z.string().describe("Route table number to query"),
    },
    async (params) => {
      return client.request("/vpc/v2/getRouteTableDetail", params);
    }
  );

  defineTool(
    server,
    "ncloud_get_routes",
    "List all routes in a specific route table",
    {
      routeTableNo: z.string().describe("Route table number"),
      vpcNo: z.string().describe("VPC number"),
    },
    async (params) => {
      return client.request("/vpc/v2/getRouteList", params);
    }
  );

  // ─── Create Tool ─────────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_create_route_table",
    "Create a new route table in a VPC",
    {
      vpcNo: z.string(reqField("vpcNo")).describe("VPC number to create route table in"),
      supportedSubnetTypeCode: z.string(reqField("supportedSubnetTypeCode")).describe("Supported subnet type (PUBLIC or PRIVATE)"),
      routeTableName: z.string().max(30, {
        message: maxLenMessage("routeTableName", 30),
      }).optional().describe("Route table name (max 30 characters)"),
      routeTableDescription: z.string().optional().describe("Description for the route table"),
    },
    async (params) => {
      return client.request("/vpc/v2/createRouteTable", params);
    }
  );

  // ─── Route Management Tool ─────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_add_route",
    "Add a route to a route table",
    {
      routeTableNo: z.string(reqField("routeTableNo")).describe("Route table number"),
      vpcNo: z.string(reqField("vpcNo")).describe("VPC number"),
      destinationCidrBlock: z.string(reqField("destinationCidrBlock")).regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\/\d{1,2}$/, {
        message: cidrMessage("destinationCidrBlock", "0.0.0.0/0"),
      }).describe("Destination CIDR block (e.g., 0.0.0.0/0)"),
      targetTypeCode: z.string(reqField("targetTypeCode")).describe(`Target type code: ${targetTypes}${transitTypeNote}`),
      targetNo: z.string(reqField("targetNo")).describe(targetNoDesc),
      // 가이드 networking-vpc-routetable-addroute: routeList.N.targetName 은 Required(세 존 동일).
      targetName: z.string(reqField("targetName")).describe(
        opts.transitVpc
          ? "Target name (NAT Gateway / VPC Peering / VGW / Transit VPC Connect name; see ncloud_get_routes or ncloud_list_transit_vpc_connects)"
          : "Target name (NAT Gateway / VPC Peering / VGW name)"
      ),
    },
    async (params) => {
      const { routeTableNo, vpcNo, destinationCidrBlock, targetTypeCode, targetNo, targetName } = params;
      const requestParams: any = {
        routeTableNo,
        vpcNo,
        "routeList.1.destinationCidrBlock": destinationCidrBlock,
        "routeList.1.targetTypeCode": targetTypeCode,
        "routeList.1.targetNo": targetNo,
      };
      requestParams["routeList.1.targetName"] = targetName;
      const result = await client.request("/vpc/v2/addRoute", requestParams);
      return result;
    }
  );

  // ─── Destructive Tools (with confirm gate) ─────────────────────────────────

  // ─── Subnet Association Tools ────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_get_route_table_subnets",
    "List subnets associated with a specific route table",
    {
      routeTableNo: z.string().describe("Route table number"),
    },
    async (params) => {
      return client.request("/vpc/v2/getRouteTableSubnetList", params);
    }
  );

  defineTool(
    server,
    "ncloud_add_route_table_subnet",
    "Associate a subnet with a route table",
    {
      routeTableNo: z.string(reqField("routeTableNo")).describe("Route table number"),
      vpcNo: z.string(reqField("vpcNo")).describe("VPC number"),
      subnetNo: z.string(reqField("subnetNo")).describe("Subnet number to associate"),
    },
    async (params) => {
      const { routeTableNo, vpcNo, subnetNo } = params;
      const requestParams: any = {
        routeTableNo,
        vpcNo,
        "subnetNoList.1": subnetNo,
      };
      const result = await client.request("/vpc/v2/addRouteTableSubnet", requestParams);
      return result;
    }
  );

  defineTool(
    server,
    "ncloud_remove_route_table_subnet",
    "⚠️ Destructive: Remove a subnet association from a route table. Set confirm=true to execute.",
    {
      routeTableNo: z.string(reqField("routeTableNo")).describe("Route table number"),
      vpcNo: z.string(reqField("vpcNo")).describe("VPC number"),
      subnetNo: z.string(reqField("subnetNo")).describe("Subnet number to remove from route table"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      const { confirm, routeTableNo, vpcNo, subnetNo } = params;
      const requestParams: any = {
        routeTableNo,
        vpcNo,
        "subnetNoList.1": subnetNo,
      };
      const result = await client.request("/vpc/v2/removeRouteTableSubnet", requestParams);
      return result;
    },
    { destructive: { message: (params) => `⚠️ This will remove Subnet [${params.subnetNo}] from Route Table [${params.routeTableNo}]. Do you want to proceed? (yes/no)\n\nTo execute, call this tool again with confirm=true.` } }
  );

  // ─── Description Tool ──────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_set_route_table_description",
    "Update the description of a route table",
    {
      routeTableNo: z.string(reqField("routeTableNo")).describe("Route table number"),
      routeTableDescription: z.string(reqField("routeTableDescription")).describe("New description for the route table"),
    },
    async (params) => {
      return client.request("/vpc/v2/setRouteTableDescription", params);
    }
  );

  // ─── Destructive Tools (with confirm gate) ─────────────────────────────────

  defineTool(
    server,
    "ncloud_delete_route_table",
    "⚠️ Destructive: Permanently delete a route table. Set confirm=true to execute.",
    {
      routeTableNo: z.string(reqField("routeTableNo")).describe("Route table number to delete"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      const { confirm, ...apiParams } = params;
      const result = await client.request("/vpc/v2/deleteRouteTable", apiParams);
      return result;
    },
    { destructive: { noun: "Route Table", describe: (params) => params.routeTableNo } }
  );

  defineTool(
    server,
    "ncloud_remove_route",
    "⚠️ Destructive: Remove a route from a route table. Set confirm=true to execute.",
    {
      routeTableNo: z.string(reqField("routeTableNo")).describe("Route table number"),
      vpcNo: z.string(reqField("vpcNo")).describe("VPC number"),
      destinationCidrBlock: z.string(reqField("destinationCidrBlock")).regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\/\d{1,2}$/, {
        message: cidrMessage("destinationCidrBlock", "0.0.0.0/0"),
      }).describe("Destination CIDR block of the route to remove"),
      targetTypeCode: z.string(reqField("targetTypeCode")).describe(`Target type code: ${targetTypes}${transitTypeNote}`),
      targetNo: z.string(reqField("targetNo")).describe(targetNoDesc),
      // 가이드 networking-vpc-routetable-removeroute: routeList.N.targetName Required(세 존 동일) — 없으면 900
      //   으로 경로를 지울 수 없었다(금융존 테스트 E-09). ncloud_get_routes 의 targetName 값을 그대로 넘긴다.
      targetName: z.string(reqField("targetName")).describe("Target name of the route (see ncloud_get_routes)"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      const { confirm, routeTableNo, vpcNo, destinationCidrBlock, targetTypeCode, targetNo, targetName } = params;
      const requestParams: any = {
        routeTableNo,
        vpcNo,
        "routeList.1.destinationCidrBlock": destinationCidrBlock,
        "routeList.1.targetTypeCode": targetTypeCode,
        "routeList.1.targetNo": targetNo,
        "routeList.1.targetName": targetName,
      };
      const result = await client.request("/vpc/v2/removeRoute", requestParams);
      return result;
    },
    { destructive: { message: (params) => `⚠️ This will permanently remove route [${params.destinationCidrBlock}] from Route Table [${params.routeTableNo}]. Do you want to proceed? (yes/no)\n\nTo execute, call this tool again with confirm=true.` } }
  );
}
