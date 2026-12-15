/** 内置工具集合：一个函数装配完，CLI 与测试都从这里取。 */
import { ToolRegistry, type ToolRegistryOptions } from "./registry";
import { listDirTool, readFileTool, writeFileTool } from "./fs-tools";
import { extractLinksTool } from "./extract-links";
import { fetchPageTool } from "./fetch-page";
import { imageSearchTool } from "./image-search";
import { webSearchTool } from "./web-search";
import { webFetchTool } from "./web-fetch";

export function createDefaultRegistry(options: ToolRegistryOptions = {}): ToolRegistry {
  return new ToolRegistry(options)
    .register(webSearchTool)
    .register(imageSearchTool)
    .register(webFetchTool)
    .register(fetchPageTool)
    .register(extractLinksTool)
    .register(writeFileTool)
    .register(readFileTool)
    .register(listDirTool);
}

export { ToolRegistry };
