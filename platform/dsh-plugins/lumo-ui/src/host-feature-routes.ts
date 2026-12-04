import type { Context } from '@deepseek-ai/cordis'
import { registerComputerUseRoutes } from './computer-use-api.ts'
import { registerRemoteComputerRoutes } from './remote-computer-api.ts'
import { registerDesktopPetReceiptRoutes } from './desktop-pet-receipts.ts'

/** 设备功能使用各自路由模块，入口只负责统一装配。 */
export function registerHostFeatureRoutes(ctx: Context, local: boolean): void {
  registerComputerUseRoutes(ctx, local)
  registerRemoteComputerRoutes(ctx, local)
  registerDesktopPetReceiptRoutes(ctx, local)
}
