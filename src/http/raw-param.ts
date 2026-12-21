import { createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { NodeRequest } from "@nestjs/platform-node";

/** 部分资源 ID 以 URL 中的原文查找。按 Nest 已匹配的路径模板定位，保留百分号编码。 */
export const RawParam = createParamDecorator((name: string, context: ExecutionContext): string => {
  const request = context.switchToHttp().getRequest<NodeRequest>();
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (!path.includes("%")) return request.params[name];
  const template = request.route!.path.split("/");
  const index = template.findIndex(part => part.split("\\", 1)[0] === ":" + name);
  const value = path.split("/")[index];
  // 例如 :runId\:cancel 的动作后缀不属于 runId。
  return template[index].includes("\\:") ? value.slice(0, value.lastIndexOf(":")) : value;
});
